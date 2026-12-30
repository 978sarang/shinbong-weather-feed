/**
 * 신봉동 날씨 피드 (Google Apps Script 판)
 * 기상청 단기예보·초단기실황과 에어코리아 실측 미세먼지를 받아 weather.json 하나로 정리하고,
 * 웹 앱 주소(…/exec)로 그 JSON을 돌려준다. GitHub 판(fetch.py)과 같은 모양이다.
 *
 * 처음 한 번:
 *  1) 프로젝트 설정(톱니바퀴) > 스크립트 속성 > DATA_GO_KR_KEY 에 공공데이터포털 인증키(Decoding) 넣기
 *  2) 위 함수 목록에서 setup 을 골라 실행 (권한 허용) → 10분마다 update 가 돈다
 *  3) 배포 > 새 배포 > 웹 앱, 실행: 나, 액세스: 모든 사용자 → 나온 …/exec 주소를 위젯에 연결
 * 인증키는 스크립트 속성에만 있고, 응답 JSON에는 들어가지 않는다.
 */
const NX = 61, NY = 122; // 용인시 수지구 신봉동 (기상청 5km 격자)
const STATIONS = ['수지', '신봉동', '풍덕천동', '상현동', '성복동', '죽전동', '동천동']; // 가까운 순서
const KMA = 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/';
const AIR = 'https://apis.data.go.kr/B552584/ArpltnInforInqireSvc/getCtprvnRltmMesureDnsty';
const H = 3600000, KST = 9 * H, CHUNK = 8000;

/* ---------- 웹 앱: 저장된 JSON을 돌려줌 (최근 실행 기록 runs 포함) ---------- */
function doGet() {
  let text = load_() || JSON.stringify({ source: 'none' });
  try { const o = JSON.parse(text); o.runs = runlog_(); text = JSON.stringify(o); } catch (e) { }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- 처음 한 번: 10분마다 도는 예약 만들기 ---------- */
function setup() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('update').timeBased().everyMinutes(10).create();
  update();
}

/* ---------- 갱신 ---------- */
let DEADLINE = 0; // Apps Script 한 번 실행은 6분까지: 4분 안에 끝내고 받은 만큼 저장
function update() {
  const start = Date.now();
  DEADLINE = start + 4 * 60000;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { log_({ s: start, e: Date.now(), r: '앞 실행이 아직 도는 중' }); return; }
  log_({ s: start, r: '시작' });
  let note = '';
  try {
    const memo = {}; // 이어받기: 받은 응답은 다시 요청하지 않음
    let out = null, missing = [];
    for (let round = 0; round < 3; round++) { // 늦거나 끊긴 것만 다시 (최대 3번)
      const r = build_(memo);
      if (r.out) { out = r.out; save_(JSON.stringify(out)); } // 받은 만큼 바로 저장
      missing = r.missing;
      if (!missing.length || Date.now() > DEADLINE - 40000) break;
      Utilities.sleep(15000);
    }
    if (!out) throw new Error('기상청 예보를 하나도 받지 못함 (지난 값 그대로 둠)');
    note = '저장' + (missing.length ? ' (못 받은 것: ' + missing.join(', ') + ')' : '');
    console.log(note, out.updated, '기온', out.now.temp);
  } catch (e) {
    note = '실패: ' + String(e).slice(0, 120);
    throw e;
  } finally {
    log_({ s: start, e: Date.now(), r: note || '중단' });
    lock.releaseLock();
  }
}

/* ---------- 실행 기록: 최근 30번 ---------- */
function runlog_() { try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('runlog') || '[]'); } catch (e) { return []; } }
function log_(x) {
  const t = v => v ? Utilities.formatDate(new Date(v), 'Asia/Seoul', 'MM-dd HH:mm:ss') : null;
  const list = runlog_().filter(r => r.s !== t(x.s));
  list.unshift({ s: t(x.s), e: t(x.e), r: x.r });
  PropertiesService.getScriptProperties().setProperty('runlog', JSON.stringify(list.slice(0, 30)));
}

/* ---------- 저장: 스크립트 속성에 나눠 담기 (한 칸 9KB 제한) ---------- */
function save_(text) {
  const p = PropertiesService.getScriptProperties(), n = Math.ceil(text.length / CHUNK), all = {};
  for (let i = 0; i < n; i++) all['feed_' + i] = text.slice(i * CHUNK, (i + 1) * CHUNK);
  all.feed_n = String(n);
  p.setProperties(all, false);
}
function load_() {
  const p = PropertiesService.getScriptProperties(), n = Number(p.getProperty('feed_n') || 0);
  let s = '';
  for (let i = 0; i < n; i++) s += p.getProperty('feed_' + i) || '';
  return s || null;
}

/* ---------- 요청 ---------- */
function key_() {
  const k = (PropertiesService.getScriptProperties().getProperty('DATA_GO_KR_KEY') || '').trim();
  if (!k) throw new Error('스크립트 속성 DATA_GO_KR_KEY 가 없습니다');
  return k.indexOf('%') >= 0 ? decodeURIComponent(k) : k; // Encoding 키를 넣어도 되게
}
class NetError extends Error {}
function get_(memo, url, params) {
  const q = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
  const mk = url + '?' + q;
  if (memo[mk]) return memo[mk];
  const full = mk + '&serviceKey=' + encodeURIComponent(key_());
  let body = null, err = null;
  for (let n = 0; n < 2 && body == null; n++) {
    if (DEADLINE && Date.now() > DEADLINE) throw new NetError('시간 초과: 이번 실행은 여기까지');
    try {
      const r = UrlFetchApp.fetch(full, { muteHttpExceptions: true, headers: { 'User-Agent': 'shinbong-weather-feed' } });
      if (r.getResponseCode() >= 500) throw new Error('HTTP ' + r.getResponseCode());
      body = r.getContentText('UTF-8');
    } catch (e) { err = e; Utilities.sleep(3000); }
  }
  if (body == null) throw new NetError(String(err));
  let j;
  try { j = JSON.parse(body); } catch (e) { throw new Error('JSON이 아닌 응답: ' + body.slice(0, 200)); }
  const code = ((j.response || {}).header || {}).resultCode;
  if (code == null || code === '00') memo[mk] = j; // 정상 응답만 이어받기
  return j;
}
function kma_(memo, op, base, rows) {
  const j = get_(memo, KMA + op, { pageNo: 1, numOfRows: rows, dataType: 'JSON', base_date: ymd_(base), base_time: hm_(base), nx: NX, ny: NY });
  const head = (j.response || {}).header || {};
  if (head.resultCode !== '00') { throw new Error(op + ' ' + ymd_(base) + hm_(base) + ': ' + head.resultCode + ' ' + head.resultMsg); }
  return j.response.body.items.item;
}

/* ---------- 시간 (모두 한국 시각 기준) ---------- */
const k_ = ms => new Date(ms + KST); // UTC 게터로 읽으면 한국 시각
const pad = n => String(n).padStart(2, '0');
const ymd_ = ms => { const d = k_(ms); return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()); };
const hm_ = ms => { const d = k_(ms); return pad(d.getUTCHours()) + pad(d.getUTCMinutes()); };
const hourOf = ms => k_(ms).getUTCHours();
const dayStart = ms => Math.floor((ms + KST) / (24 * H)) * 24 * H - KST; // 한국 자정
const atHour = (ms, h, m) => dayStart(ms) + h * H + (m || 0) * 60000;
const stamp_ = i => Date.UTC(+i.fcstDate.slice(0, 4), +i.fcstDate.slice(4, 6) - 1, +i.fcstDate.slice(6, 8), +i.fcstTime.slice(0, 2), +i.fcstTime.slice(2, 4)) - KST;
const isDay = ms => { const h = hourOf(ms); return h >= 7 && h < 18; };

function wmo_(sky, pty) {
  pty = Number(pty || 0);
  if (pty) return ({ 1: 61, 2: 61, 3: 71, 4: 80, 5: 51, 6: 51, 7: 71 })[pty] || 61;
  return ({ 1: 0, 3: 2, 4: 3 })[Number(sky || 1)] ?? 2;
}
// 기상청 겨울철 체감온도: 기온 10도 이하, 풍속 1.3m/s 이상일 때. 그 밖에는 기온 그대로
function feels_(t, wsd) {
  const v = parseFloat(wsd) * 3.6;
  if (!isFinite(v) || t > 10 || v < 4.68) return t;
  const p = Math.pow(v, 0.16);
  return Math.round((13.12 + 0.6215 * t - 11.37 * p + 0.3965 * p * t) * 10) / 10;
}
function vilageBase_(now) { // 최근 단기예보 발표 (02,05,…,23시, 10분 뒤 제공)
  const t = now - 15 * 60000, h = hourOf(t), hs = [2, 5, 8, 11, 14, 17, 20, 23].filter(x => x <= h);
  return hs.length ? atHour(t, hs[hs.length - 1]) : atHour(t - 24 * H, 23);
}

/* ---------- 한 번 모으기 ---------- */
function build_(memo) {
  const now = Date.now(), missing = [];
  let old = {};
  try { old = JSON.parse(load_() || '{}'); } catch (e) { }
  const miss = (what, e) => { console.log(what + ' 실패: ' + e); if (e instanceof NetError && missing.indexOf(what) < 0) missing.push(what); };

  // 1) 초단기실황: 정시 자료가 40분 뒤 나옴. 안 되면 한 시간 전
  let ncstBase = Math.floor((now - 45 * 60000) / H) * H, ncst = {};
  for (const back of [0, 1]) {
    try { const b = ncstBase - back * H; kma_(memo, 'getUltraSrtNcst', b, 50).forEach(i => ncst[i.category] = i.obsrValue); ncstBase = b; break; }
    catch (e) { miss('실황', e); }
  }
  // 2) 초단기예보 (30분 발표, 45분 뒤 제공)
  const grid = {};
  try {
    const t = now - 50 * 60000, uf = Math.floor(t / H) * H + 30 * 60000;
    kma_(memo, 'getUltraSrtFcst', uf, 200).forEach(i => { (grid[stamp_(i)] = grid[stamp_(i)] || {})[i.category] = i.fcstValue; });
  } catch (e) { miss('초단기예보', e); }
  // 3) 단기예보: 오늘 최저·최고는 이른 발표(02시 또는 전날 23시)에만 있다
  const late = vilageBase_(now);
  let early = atHour(now, 2);
  if (now < early + 15 * 60000) early = atHour(now - 24 * H, 23);
  const extremes = {}, vil = {};
  for (const base of early !== late ? [early, late] : [late]) {
    try {
      kma_(memo, 'getVilageFcst', base, 2000).forEach(i => {
        const t = stamp_(i);
        if (i.category === 'TMX' || i.category === 'TMN') (extremes[dayStart(t)] = extremes[dayStart(t)] || {})[i.category] = parseFloat(i.fcstValue);
        else (vil[t] = vil[t] || {})[i.category] = i.fcstValue;
      });
    } catch (e) { miss('단기예보', e); }
  }
  if (!Object.keys(vil).length && !Object.keys(grid).length) return { out: null, missing: missing.length ? missing : ['예보'] };

  // 시간별: 단기예보 위에 초단기예보(더 최신)를 덮는다
  const hours = {};
  Object.keys(vil).forEach(t => { const d = vil[t]; if ('TMP' in d) hours[t] = { temp: parseFloat(d.TMP), sky: d.SKY, pty: d.PTY, wsd: d.WSD, reh: d.REH }; });
  Object.keys(grid).forEach(t => {
    const d = grid[t], h = hours[t] = hours[t] || {};
    if ('T1H' in d) h.temp = parseFloat(d.T1H);
    if (d.WSD != null && d.WSD !== '') h.wsd = d.WSD;
    if (d.REH != null && d.REH !== '') h.reh = d.REH;
    if ('SKY' in d) h.sky = d.SKY;
    if ('PTY' in d) h.pty = d.PTY;
  });
  const keys = Object.keys(hours).map(Number).sort((a, b) => a - b), start = Math.floor(now / H) * H - H;
  let hourList = keys.filter(t => t >= start && hours[t].temp != null).slice(0, 48).map(t => {
    const h = hours[t], o = { at: t, temp: Math.round(h.temp * 10) / 10, code: wmo_(h.sky, h.pty), day: isDay(t), feels: feels_(h.temp, h.wsd) };
    if (h.reh != null && h.reh !== '') o.hum = Math.round(parseFloat(h.reh));
    return o;
  });
  // 일부만 받아 시간표가 짧아졌으면 뒷부분은 지난 값으로 (잘리지 않게)
  const last = hourList.length ? hourList[hourList.length - 1].at : start - 1;
  hourList = hourList.concat((old.hours || []).filter(h => h.at > last).slice(0, 48 - hourList.length));

  // 일별: 오늘·내일·모레
  const oldDays = {}; (old.days || []).forEach(d => oldDays[d.at] = d);
  const days = [];
  for (let k = 0; k < 3; k++) {
    const d0 = dayStart(now) + k * 24 * H, inDay = keys.filter(t => dayStart(t) === d0 && hours[t].temp != null);
    const temps = inDay.map(t => hours[t].temp), ex = extremes[d0] || {};
    let hi = 'TMX' in ex ? ex.TMX : temps.length ? Math.max.apply(null, temps) : null;
    let lo = 'TMN' in ex ? ex.TMN : temps.length ? Math.min.apply(null, temps) : null;
    const od = oldDays[d0];
    if (od) {
      if (!('TMX' in ex) && od.hi != null) hi = hi == null ? od.hi : Math.max(hi, od.hi);
      if (!('TMN' in ex) && od.lo != null) lo = lo == null ? od.lo : Math.min(lo, od.lo);
    }
    const daytime = inDay.filter(t => hourOf(t) >= 6 && hourOf(t) <= 21).map(t => hours[t]);
    const rain = daytime.filter(h => Number(h.pty || 0));
    const noonT = inDay.find(t => hourOf(t) >= 12), noon = noonT != null ? hours[noonT] : daytime[0] || {};
    const code = rain.length ? wmo_(null, rain[0].pty) : wmo_(noon.sky, 0);
    if (hi != null && lo != null) days.push({ at: d0, hi: hi, lo: lo, code: code });
  }

  // 지금: 실황 기온 + 가장 가까운 예보의 하늘상태
  let curT = now, cur = {};
  if (keys.length) { curT = keys.reduce((a, b) => Math.abs(b - now) < Math.abs(a - now) ? b : a); cur = hours[curT]; }
  if (!('T1H' in ncst)) { ncst = { T1H: cur.temp, WSD: cur.wsd, REH: cur.reh, PTY: cur.pty }; ncstBase = curT; }
  const nowObj = { at: ncstBase, temp: parseFloat(ncst.T1H), code: wmo_(cur.sky, ncst.PTY != null ? ncst.PTY : cur.pty), day: isDay(now) };
  nowObj.feels = feels_(nowObj.temp, ncst.WSD);
  if (ncst.REH != null && ncst.REH !== '') nowObj.hum = Math.round(parseFloat(ncst.REH));
  if (ncst.WSD != null && ncst.WSD !== '') nowObj.wind = parseFloat(ncst.WSD);

  // 4) 에어코리아 실측 미세먼지
  let dust = old.dust || null;
  try {
    const j = get_(memo, AIR, { returnType: 'json', numOfRows: 300, pageNo: 1, sidoName: '경기', ver: '1.0' });
    const items = {}; ((j.response || {}).body || {}).items.forEach(i => items[i.stationName] = i);
    const num = v => (v == null || v === '' || v === '-' || isNaN(parseFloat(v))) ? null : parseFloat(v);
    const s = STATIONS.find(s => items[s] && num(items[s].pm10Value) != null);
    if (s) dust = { pm10: num(items[s].pm10Value), pm25: num(items[s].pm25Value), station: s, time: items[s].dataTime };
    else console.log('측정소를 찾지 못함: ' + Object.keys(items).slice(0, 40).join(','));
  } catch (e) { miss('미세먼지', e); }

  const out = { source: 'kma', via: 'gas', updated: Utilities.formatDate(new Date(now), 'Asia/Seoul', "yyyy-MM-dd'T'HH:mmXXX"), updatedMs: now,
    grid: [NX, NY], now: nowObj, hours: hourList, days: days, dust: dust };
  return { out: out, missing: missing };
}
