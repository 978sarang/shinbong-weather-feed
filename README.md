# 신봉동 날씨 피드

안드로이드 Claude 위젯 '신봉동 날씨'가 읽는 데이터 파일(`weather.json`)을 30분마다 만드는 저장소입니다.

- 기온·예보: 기상청 단기예보 조회서비스 (초단기실황, 초단기예보, 단기예보), 격자 61,122 (용인시 수지구 신봉동)
- 미세먼지: 에어코리아 대기오염정보, 수지 측정소 (없으면 가까운 측정소)
- 인증키: 저장소 Settings → Secrets and variables → Actions의 `DATA_GO_KR_KEY` (코드와 결과 파일에는 들어가지 않음)

## 처음 설정

1. Settings → Secrets and variables → Actions → New repository secret
   - Name: `DATA_GO_KR_KEY`
   - Secret: 공공데이터포털 마이페이지의 일반 인증키 (Decoding 키 권장, Encoding 키도 됨)
2. Settings → General → 맨 아래 Danger Zone → Change visibility → Public
   (위젯이 `weather.json`을 로그인 없이 읽으려면 공개여야 합니다. 키는 Secrets에 있어서 공개되지 않습니다.)
3. Actions 탭 → '신봉동 날씨 갱신' → Run workflow 로 한 번 실행해서 `weather.json`이 생기는지 확인

위젯은 이 파일이 3시간 넘게 갱신되지 않으면 자동으로 Open-Meteo 예보로 돌아갑니다.
