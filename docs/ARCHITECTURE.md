# 아키텍처

## 1. 프로세스와 Worker

```
Renderer (sandbox)              React UI. 파일·네트워크·Node API 없음
   │  contextBridge: invoke / on
Main                            창과 생명주기, IPC 검사, 자격증명 암복호화, 파일 대화상자, 죽은 프로세스 재시작
   │  MessagePort RPC
   ├─ Engine  (Control Plane)   정의·이력·스케줄·모니터링, 실행 대기열과 한도, 채널 연결 관리
   │    ├─ Storage Worker       SQLite 한 곳에서만 접근
   │    ├─ Report Worker        HTML·Excel
   │    └─ Endpoint Worker × N  접속 하나에 Worker 하나. 드라이버는 여기서만 로드
   ├─ Runs                      시나리오와 업무 흐름을 실행하는 Worker
   │    ├─ 시나리오 실행마다 Worker 하나
   │    └─ 업무 흐름이 나눠 쓰는 Worker Pool
   └─ Data    (Data Plane)      이벤트가 지나가는 길
        ├─ Pipeline Worker × N  스트림마다, 필요하면 partition을 나눠 여러 개
        ├─ Line Worker × N      가상 라인
        └─ Load Worker × N      부하 생성과 도착 확인
```

- **Control Plane과 Data Plane을 나눴다.** Engine은 무엇을 돌릴지 정하고 결과를 모은다. 이벤트 하나하나는 Data 프로세스 안에서만 움직이고, Engine에는 1초마다 합계만 간다.
- **Workflow Runtime(Runs)과 Event Stream Runtime(Data)은 서로 모른다.** 둘을 잇는 것은 스트림의 "업무 흐름 시작" 출력 하나이고, 이벤트 묶음 하나에 실행 하나를 요청한다.
- 드라이버 오류는 Endpoint Worker 하나를, 흐름의 오류는 Runs의 Worker 하나를, 스트림의 오류는 Pipeline Worker 하나를 끝낸다. Main은 죽은 프로세스를 다시 띄우고, Engine이 하던 일을 이어서 시작한다.
- Runs를 Engine에서 떼어 낸 이유: V8은 Worker가 메모리 한도를 크게 넘는 덩어리를 한 번에 요청하면 Worker가 아니라 **프로세스 전체**를 끝낸다. 메모리를 다 쓰는 흐름이 있어도 Engine과 스트림은 살아 있어야 한다.

## 2. 모듈과 의존 방향

```
shared    모델(zod)·IPC 계약                                        ← 모두
core      순수 규칙: template, condition, codec, mapping, graph, csv, histogram, integrity
engine    Channel Port, Endpoint Runtime, Graph Runner, Journal, Trace     → core, shared
stream    Pipeline, Progress, Sink, Source, Store                          → core, engine 일부, shared
sim       가상 라인                                                        → core, engine 일부, shared
load      부하 생성과 측정                                                  → core, engine 일부, shared
adapters  프로토콜별 구현                                                   → core(port 타입), shared
host      조립(composition root), 프로세스·Worker 진입점, storage, report, ai → 전부
main / preload / renderer                                                   → shared
```

`tests/unit/architecture.test.ts`가 이 방향을 검사한다. `engine`, `stream`, `core`는 `adapters`를 import할 수 없고 프로토콜 이름을 문자열로도 알지 못한다. Clean Architecture의 안쪽이 `core`와 `engine`, 바깥쪽이 `adapters`와 `host`다. 배포 단위는 하나(Modular Monolith)다.

## 3. Protocol Adapter (K1)

```ts
interface ProtocolAdapter {
  manifest: AdapterManifest; // 화면 양식, 작업 목록, 능력
  createClient(config, ctx): Endpoint; // 실제 시스템에 말을 거는 쪽
  createSimulator?(config, ctx): Endpoint; // 시스템 역할을 대신하는 쪽
}
interface Endpoint {
  open(): Promise<void>;
  close(): Promise<void>;
  execute(op, signal): Promise<OperationResult>;
}
```

- 엔진은 `manifest`와 `Endpoint`만 안다. 노드 속성 화면도 `manifest.operations`로 그리므로 프로토콜을 더해도 화면을 고치지 않는다.
- 새 프로토콜 추가 = `src/adapters/<name>/` 작성 + `src/adapters/registry.ts`에 한 줄. 이 줄의 `peer`는 가상 서버 설정에서 그 서버에 붙는 Client 설정을 만든다. manifest만 먼저 읽고, 드라이버는 쓰는 Worker 안에서만 로드한다.
- 스트림의 입력으로 쓸 때 필요한 성질(`log`·`push`·`poll`, 멈출 수 있는지)도 `manifest.source`가 말한다. 스트림 엔진도 프로토콜 이름을 모른다.
- Plugin도 같은 인터페이스다. manifest는 데이터(`plugin.json`)이고 코드는 Endpoint Worker 안에서만 로드한다. [SDK](../sdk/README.md)
- 답을 포기한 요청 뒤에는 늦은 답이 다음 요청의 답으로 섞이지 않도록, TCP·WebSocket은 다음 요청 전에 연결을 새로 맺는다.
- 인코딩, Correlation ID 추출, 장애 주입, 규칙 응답, Trace 발행은 공통 `EndpointRuntime`이 맡는다. Adapter는 전송만 한다.

## 4. 실제·가상 동일 인터페이스 (K2)

시나리오는 `Channel`만 참조한다. 실행 시점에 환경이 `ChannelPort`를 만든다.

|                             | 실제(real)                                                      | 가상(virtual)           |
| --------------------------- | --------------------------------------------------------------- | ----------------------- |
| peer(InLoop가 말을 거는 쪽) | 실제 주소로 접속                                                | 가상 서버 주소로 접속   |
| system(시스템 자신)         | 없음. 실제 시스템이 스스로 동작                                 | Simulator Endpoint      |
| `execute(actor=peer)`       | 동작                                                            | 동작                    |
| `execute(actor=system)`     | 건너뜀(실제 시스템이 해야 할 일)                                | Simulator가 발신        |
| `waitFor(emitted)`          | peer가 받은 메시지                                              | 같음                    |
| `waitFor(received)`         | 공유 매체(Kafka·MQTT)면 관찰 가능, 아니면 실행 전 검사에서 오류 | Simulator가 받은 메시지 |
| `fault`                     | peer 쪽에 적용                                                  | Simulator 쪽에 적용     |

모드는 `Real`(전부 실제), `Simulation`(전부 가상), `Hybrid`(시스템별 선택)이다. 모드를 바꿔도 시나리오는 바뀌지 않는다.

## 5. Scenario Graph

노드: `start`, `end`, `action`, `expect`, `assert`, `map`, `set`, `delay`, `fault`, `verify`, `condition`, `fork`, `join`, `loop`, `file`, `workflow`, `pipeline`, `line`, `load`. 뒤의 네 개로 시나리오가 다른 엔진을 켜고, 장애를 넣고, 결과를 기다린다. 업무 흐름은 이 가운데 테스트에만 쓰는 노드를 뺀 나머지를 쓴다.

- 순차: 연결선을 따라간다.
- 병렬: `fork`의 모든 출력이 동시에 실행되고 같은 `join`에서 모인다.
- 조건: `condition`의 `true`/`false` 출력.
- 반복: `loop`의 `body`가 다시 `loop`로 돌아오면 다음 회차, 끝나면 `done`. 횟수·목록·조건 반복과 동시 실행 수를 지원한다. 대량 메시지는 이 방식으로 만든다.
- 판정 원칙: **확인하지 못한 것은 성공이 아니다.** 없는 값과의 비교, 없는 목록 반복, 키가 없는 전달 검사, 상한까지 끝나지 않은 조건 반복은 모두 실패다. `tests/unit/verdicts.test.ts`가 이 원칙을 지킨다.
- 실행 전 `validateGraph`가 끊긴 연결, 반복 밖 순환, 만나지 않는 병렬 분기, 관찰 불가능한 대기를 찾는다.

표현식은 `{{path}}` 치환과 정해진 비교 연산자만 지원한다. `eval`이나 사용자 script는 없다.

## 6. Trace와 Correlation

메시지마다 `(runId, correlationId, channel, side, direction, 시각, 소요시간, payload, 장애 표시)`를 남긴다. Correlation ID는 header 또는 payload 경로에서 뽑고, 보낼 때는 header를 지원하는 프로토콜이면 자동으로 넣는다. Trace는 묶음으로 저장하고 UI에는 200ms마다 요약만 보낸다.

## 7. 보안

- Renderer: `sandbox`, `contextIsolation`, `nodeIntegration=false`, CSP `default-src 'none'`(script는 앱 자신만), 외부 이동·새 창·권한 요청 거부, `app://` 전용 scheme.
- IPC: 정해진 채널만 받고, 발신 frame을 확인하고, zod로 검사한다.
- Fuse: `runAsNode`·`NODE_OPTIONS`·inspector 끔, asar 무결성 확인, asar에서만 로드.
- 자격증명: 설정에는 `{$secret: id}`만 남는다. 암호문은 DB, 키는 OS 저장소. 복호화 값은 접속하는 Endpoint Worker에만 전달한다.
- 가리기: 저장·표시 직전에 `Masker`가 비밀번호(원문, base64, URL·JSON escape 형태)와 이번 run의 cookie·token header 값을 가린다. 실행 중인 시나리오는 실제 값을 쓴다. 메시지 본문에 들어 있는 다른 개인정보·token은 가리지 않으므로 보고서를 밖에 줄 때 확인해야 한다.
- 업무 흐름의 저장 상태는 실제 값이 필요해 가리지 못하므로 AES-256-GCM으로 암호화한다. 키는 OS 저장소에 있다.
- 파일 단계는 설정한 폴더 안에서만 동작한다. `..`, 절대 경로, 밖을 가리키는 link를 막는다.
- Plugin은 대화상자에서 고른 것만 설치하고, 꺼진 채로 두고, SHA-256이 설치 때와 같을 때만 실행한다. Plugin 코드는 앱과 같은 권한을 갖는다.
- 보고서 HTML은 모든 값을 escape하고 script를 넣지 않는다. Excel은 수식으로 해석될 문자열을 문자 셀로 쓴다.
- Simulator는 기본으로 `127.0.0.1`에만 연다. 다른 주소로 열면 화면에 경고한다. 가상 서버와 스트림의 수신 포트는 접속한 쪽을 확인하지 않는다.

## 8. Workflow Runtime

시나리오와 같은 그래프 실행기를 쓰고, 그 위에 상태 저장과 대기열이 있다.

- **이어 하기**: 끝난 단계의 결과를 암호화해 `run_state`에 저장한다. 앱이나 Worker가 죽으면 새 Worker가 그래프를 처음부터 따라가되, 저장된 단계는 실행하지 않고 결과만 돌려준다. 실행 중에 끊긴 단계는 다시 실행한다. 두 번 실행하면 안 되는 단계는 노드에서 "다시 실행"을 끈다. 그러면 결과를 알 수 없다는 오류로 끝난다.
- **한도**: 흐름마다 동시 실행 수와 대기열 크기, 앱 전체 동시 실행 수, Worker 수, Worker 메모리. 대기열이 차면 새 실행을 거절한다. 여러 흐름이 한 번씩 돌아가며 자리를 얻어 바쁜 흐름 하나가 나머지를 막지 못한다.
- **하위 흐름**: 기다리는 부모는 자리를 내주고, 자식은 먼저 실행된다. 부모도 한도에는 계속 들어간다.
- **격리**: Worker가 죽으면 그 안의 실행을 따로 떼어 하나씩 전용 Worker에서 다시 돌린다. 메모리를 다 쓰는 실행은 거기서 혼자 실패하고, 옆에 있던 실행은 끝까지 간다. 세 번 죽으면 멈춘다.
- **파일**: 지정한 폴더 밖으로 나갈 수 없다. 쓰기는 임시 파일을 거쳐 바꿔 끼우고, 같은 파일의 변경은 모든 Worker에 걸쳐 한 번에 하나씩 한다.

## 9. Event Stream Runtime

이벤트마다 업무 흐름을 만들지 않는다. 그래프 하나가 Worker 안에서 계속 돌고 이벤트가 그 안을 지나간다.

```
Source ─▶ filter · route · transform · dedupe · window · throttle ─▶ lane queue ─▶ Batch ─▶ Sink
  ▲                                                                    │ 가득 차면            │
  └──────────────── 읽기를 멈춘다 ◀───────────────────────────────────────┘                      │
  ◀──────────────────── 끝난 데까지만 위치 저장(commit) ◀──────────────────────────────────────────┘
```

| 주제            | 방식                                                                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bounded Queue   | 출력 lane마다 `queueSize`. window가 쥔 이벤트도 상한이 있다. 메모리에 끝없이 쌓이는 곳이 없다                                                                           |
| Backpressure    | Queue가 차면 `offer`가 Promise를 돌려주고 source가 그것을 기다린다. Kafka는 fetch가 멈추고, TCP·WebSocket·MQTT는 socket 읽기가 멈추고, REST는 응답이 늦어진다           |
| 유실 방지       | Kafka는 출력이 끝난 데까지만 commit한다. 한 번만 오는 입력(MQTT·TCP·WebSocket·REST·OPC UA)은 SQLite inbox에 쓴 뒤에 받았다고 답한다. MQTT의 PUBACK도 저장된 뒤에 보낸다 |
| 순서            | partition 안에서 앞 이벤트가 끝나기 전에는 위치가 넘어가지 않는다. lane key가 같으면 출력 순서를 지킨다                                                                 |
| Retry           | 대상이 거절하면 정한 횟수만큼 간격을 늘리며 다시 보낸다. **연결이 안 되는 것은 거절로 세지 않고** 돌아올 때까지 기다린다                                                |
| DLQ             | 끝까지 거절된 이벤트는 이유와 함께 디스크에 둔다. 화면에서 다시 보내거나 버린다. 실패한 단계부터 다시 간다. DLQ가 가득 차면 스트림이 멈춘다                             |
| 재처리          | 시각을 골라 거기서부터 다시 읽는다. Kafka는 offset을, inbox는 보관한 이벤트를 되감는다. 중복 제거 기억도 비운다                                                         |
| 업무 흐름 시작  | 이벤트 묶음의 내용으로 요청 키를 만든다. 스트림이 다시 시작해도 같은 묶음은 두 번 실행되지 않는다                                                                       |
| Batch           | DB는 한 transaction, Kafka는 한 produce. 묶음이 거절되면 반씩 나눠 문제가 있는 것만 가려낸다                                                                            |
| Connection Pool | 대상마다 lane 수만큼 연결한다. 접속 하나에 여러 스트림이 붙는 가상 서버는 Engine의 Endpoint Pool이 나눠 준다                                                            |

전달 보장은 **at-least-once**다. Worker가 강제로 끝나면 commit 사이에 나간 이벤트가 다시 나갈 수 있다.

## 10. 가상 라인과 부하 시험

- **가상 라인**: 설비마다 처리시간, 흔들림, 고장, 불량률, 용량이 있다. 뒤가 막히면 앞이 멈추고(blocked), 앞이 비면 기다린다(starved). 설비의 사건(시작, 완료, 고장 등)이 채널로 나가고, 설비가 MES의 허가를 기다리게 할 수도 있다. 난수는 seed로 고정해 같은 라인을 다시 만들 수 있다. 실제 설비로 바뀐 시스템은 가상 쌍둥이가 조용해진다.
- **부하 시험**: 정한 시각에 보낼 것을 먼저 계산하고, 늦어진 시간까지 응답시간에 넣는다(coordinated omission 보정). 도착 확인은 메시지 번호로 유실과 중복을 센다.

## 11. 자원 격리와 한도

| 대상      | 한도                                                             | 넘으면                                        |
| --------- | ---------------------------------------------------------------- | --------------------------------------------- |
| 시나리오  | 동시 4개(1~20), 실행마다 1 GB                                    | 줄을 선다 / 그 실행만 실패                    |
| 업무 흐름 | 앱 전체 100개(1~1000), 흐름마다 10개(1~500), Worker 2개 × 512 MB | 대기열 → 거절 / 그 실행만 실패                |
| 스트림    | 동시 10개(1~50), 스트림마다 512 MB                               | 시작 거절 / 그 스트림만 간격을 두고 다시 시작 |
| 가상 라인 | 동시 10개(1~50)                                                  | 시작 거절                                     |
| 이력      | 종류마다 2,000개, 측정값 7일                                     | 오래된 것부터 지운다                          |

값은 **설정 → 자원 한도**에서 바꾼다. 메모리 한도는 Worker마다 V8이 지키고, 그것으로 부족한 경우를 프로세스 분리가 막는다. CPU 사용률 한도는 OS마다 방법이 달라 두지 않았다. 대신 Worker 수로 제한한다.

## 12. ADR

| 번호 | 결정                                               | 이유와 대안                                                                                                                                                                                                        |
| ---- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 001  | 엔진은 utilityProcess, 통신은 worker_threads       | Main에서 Worker를 띄우면 드라이버의 치명적 오류가 앱 전체를 끝낸다. 접속마다 프로세스를 띄우면 메모리가 크다                                                                                                       |
| 002  | 접속 하나에 Worker 하나                            | 격리와 단순함을 택했다. 접속 수가 수십 개 수준인 시험 도구라 비용이 받아들일 만하다                                                                                                                                |
| 003  | `node:sqlite` + Drizzle(`sqlite-proxy`)            | native module 제거. Drizzle은 schema·migration·일반 조회에 쓰고, 대량 Trace는 prepared statement                                                                                                                   |
| 004  | `@platformatic/kafka`                              | Phase 0 비교 결과                                                                                                                                                                                                  |
| 005  | 배포물에 native module 없음                        | OS·arch마다 같은 코드                                                                                                                                                                                              |
| 006  | npm                                                | electron-builder 수집기 호환. dev-assistant 기본값(pnpm)과 다르다                                                                                                                                                  |
| 007  | 시나리오를 그래프로 저장                           | 노드 편집기가 원본이라 목록↔그래프 변환이 필요 없다                                                                                                                                                                |
| 008  | Biome                                              | TypeScript 7에서 ESLint의 type 기반 규칙이 의존하는 JS API가 없다. 도구 하나로 lint·format                                                                                                                         |
| 010  | 한글 전문은 `iconv-lite`의 CP949                   | Node의 `euc-kr` decoder는 KS X 1001의 2,350자만 다뤄 '뷁' 같은 글자를 잃는다. 이미 DB 드라이버가 쓰는 순수 JS라 새로 들어오는 코드가 없다                                                                          |
| 011  | 정규식은 시간 제한 안에서 실행                     | 사용자가 쓴 패턴 하나가 엔진을 몇 분씩 멈출 수 있다. `node:vm`의 timeout으로 100ms에 끊는다                                                                                                                        |
| 009  | 여러 run을 동시에, 실행마다 상관 ID로 구분         | 1.0.0은 한 번에 하나였다. 이제 연결은 나눠 쓰고, 메시지는 run과 Correlation ID로 가려 받는다. 설정이 다른 같은 채널은 거절한다                                                                                     |
| 012  | 프로세스를 Engine·Runs·Data로 분리                 | 엔진 하나가 메모리 부족으로 죽어도 나머지가 산다. 한 단계 더 거쳐서 메시지 80,000건 시나리오가 약 20% 느려졌고, 격리와 맞바꿨다                                                                                    |
| 013  | Workflow 상태는 단계 결과를 저장하고 다시 따라가기 | 외부 엔진이나 Redis 없이 SQLite만으로 이어 하기가 된다. 이벤트마다 저장하는 방식보다 단순하다                                                                                                                      |
| 014  | 스트림마다 SQLite 파일 하나                        | 스트림끼리, 그리고 정의·이력과 쓰기 잠금을 나누지 않는다. 지우면 파일이 사라진다                                                                                                                                   |
| 015  | at-least-once와 중복 제거                          | 외부 시스템을 묶는 exactly-once는 상대의 지원이 필요하다. 유실은 되돌릴 수 없고 중복은 걸러낼 수 있다                                                                                                              |
| 016  | MQTT 스트림은 QoS 1까지                            | client library가 QoS 2에서는 아무도 받기 전에 확인을 보내서, 그 순간 죽으면 Broker가 다시 보내지 않는다                                                                                                            |
| 017  | `croner`, `read-excel-file`, `fflate` 추가         | cron 해석(시간대·서머타임), Excel 읽기, 수식 있는 Excel을 망가뜨리지 않기 위한 확인. 모두 순수 JS이고 MIT다. 직접 만들면 오류가 더 많은 부분만 골랐다                                                              |
| 018  | 전 이름의 데이터 폴더와 Broker 이름을 이어 씀      | 이름만 바꾸면 비밀번호의 암호화 키, Kafka consumer group의 위치, MQTT 세션을 잃고 그 사이 이벤트가 유실된다. 스트림은 처음 돌 때의 앱 이름(`flowcraft-`, `inflow-`, `inloop-`)으로 Broker에 남는다                 |
| 019  | 화면은 창이 아니라 자기 영역의 폭을 보고 배치      | 메뉴와 목록이 차지하는 폭이 화면마다 달라 창의 폭으로는 판단할 수 없다. 공용 부품(`PageBody`, `Columns`, `FIELDS`, `Charts`)이 남는 폭 없이 채우고, 배치 시험이 두 언어와 창 크기 5개에서 잘림·겹침·빈 폭을 찾는다 |
| 020  | 처음 언어는 설치 프로그램이 파일로 전달            | 설치 프로그램은 앱의 DB를 만들 수 없다. `resources/first-language`를 앱이 새 자료를 만들 때 한 번만 읽고, 없으면 OS의 언어를 쓴다. 이미 있는 자료의 언어는 바꾸지 않는다                                           |
