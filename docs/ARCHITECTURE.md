# 아키텍처

## 1. 프로세스와 Worker

```
Renderer (sandbox)            React UI. 파일·네트워크·Node API 없음
   │  contextBridge: invoke(channel, payload) / on(event)
Main process                  창, IPC 검사, 자격증명 암복호화(safeStorage), 파일 대화상자
   │  MessagePort RPC
Engine Host (utilityProcess)  Use case, Scenario Engine, Channel Port, Trace 수집
   ├─ Storage Worker          SQLite 한 곳에서만 접근
   ├─ Report Worker           HTML·Excel 생성
   └─ Endpoint Worker × N     접속 하나에 Worker 하나. Adapter는 여기서만 로드
```

- UI가 하는 일은 명령을 보내고 이벤트를 받는 것뿐이다. 통신, 반복 실행, DB 저장은 모두 다른 프로세스에 있다.
- 드라이버가 예외로 죽으면 해당 Endpoint Worker만 끝나고, 채널 상태가 `crashed`가 된다.
- Engine Host가 죽으면 Main이 감지해 다시 띄우고, 실행 중이던 run은 `aborted`로 정리한다.

## 2. 모듈과 의존 방향

```
shared   모델(zod)·IPC 계약             ← 모두
core     순수 규칙: template, condition, codec, mapping, schema, graph 검사, integrity
engine   Channel Port, Endpoint Runtime, Scenario Runner, Trace   → core, shared
adapters 프로토콜별 구현                                            → core(port 타입), shared
host     조립(composition root), Worker 진입점, storage, report, ai → 전부
main / preload / renderer                                          → shared
```

`tests/unit/architecture.test.ts`가 이 방향을 검사한다. `engine`과 `core`는 `adapters`를 import할 수 없고, 프로토콜 이름을 문자열로도 알지 못한다.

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
- 답을 포기한 요청 뒤에는 늦은 답이 다음 요청의 답으로 섞이지 않도록, TCP·WebSocket은 다음 요청 전에 연결을 새로 맺는다.
- 인코딩, Correlation ID 추출, 장애 주입, 규칙 응답, Trace 발행은 공통 `EndpointRuntime`이 맡는다. Adapter는 전송만 한다.

## 4. 실제·가상 동일 인터페이스 (K2)

시나리오는 `Channel`만 참조한다. 실행 시점에 환경이 `ChannelPort`를 만든다.

|                                | 실제(real)                                                      | 가상(virtual)           |
| ------------------------------ | --------------------------------------------------------------- | ----------------------- |
| peer(FlowCraft가 말을 거는 쪽) | 실제 주소로 접속                                                | 가상 서버 주소로 접속   |
| system(시스템 자신)            | 없음. 실제 시스템이 스스로 동작                                 | Simulator Endpoint      |
| `execute(actor=peer)`          | 동작                                                            | 동작                    |
| `execute(actor=system)`        | 건너뜀(실제 시스템이 해야 할 일)                                | Simulator가 발신        |
| `waitFor(emitted)`             | peer가 받은 메시지                                              | 같음                    |
| `waitFor(received)`            | 공유 매체(Kafka·MQTT)면 관찰 가능, 아니면 실행 전 검사에서 오류 | Simulator가 받은 메시지 |
| `fault`                        | peer 쪽에 적용                                                  | Simulator 쪽에 적용     |

모드는 `Real`(전부 실제), `Simulation`(전부 가상), `Hybrid`(시스템별 선택)이다. 모드를 바꿔도 시나리오는 바뀌지 않는다.

## 5. Scenario Graph

노드: `start`, `end`, `action`, `expect`, `assert`, `map`, `set`, `delay`, `fault`, `verify`, `condition`, `fork`, `join`, `loop`.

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
- 보고서 HTML은 모든 값을 escape하고 script를 넣지 않는다. Excel은 수식으로 해석될 문자열을 문자 셀로 쓴다.
- Simulator는 기본으로 `127.0.0.1`에만 연다. 다른 주소로 열면 화면에 경고한다.

## 8. ADR

| 번호 | 결정                                         | 이유와 대안                                                                                                                               |
| ---- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 001  | 엔진은 utilityProcess, 통신은 worker_threads | Main에서 Worker를 띄우면 드라이버의 치명적 오류가 앱 전체를 끝낸다. 접속마다 프로세스를 띄우면 메모리가 크다                              |
| 002  | 접속 하나에 Worker 하나                      | 격리와 단순함을 택했다. 접속 수가 수십 개 수준인 시험 도구라 비용이 받아들일 만하다                                                       |
| 003  | `node:sqlite` + Drizzle(`sqlite-proxy`)      | native module 제거. Drizzle은 schema·migration·일반 조회에 쓰고, 대량 Trace는 prepared statement                                          |
| 004  | `@platformatic/kafka`                        | Phase 0 비교 결과                                                                                                                         |
| 005  | 배포물에 native module 없음                  | OS·arch마다 같은 코드                                                                                                                     |
| 006  | npm                                          | electron-builder 수집기 호환. dev-assistant 기본값(pnpm)과 다르다                                                                         |
| 007  | 시나리오를 그래프로 저장                     | 노드 편집기가 원본이라 목록↔그래프 변환이 필요 없다                                                                                       |
| 008  | Biome                                        | TypeScript 7에서 ESLint의 type 기반 규칙이 의존하는 JS API가 없다. 도구 하나로 lint·format                                                |
| 010  | 한글 전문은 `iconv-lite`의 CP949             | Node의 `euc-kr` decoder는 KS X 1001의 2,350자만 다뤄 '뷁' 같은 글자를 잃는다. 이미 DB 드라이버가 쓰는 순수 JS라 새로 들어오는 코드가 없다 |
| 011  | 정규식은 시간 제한 안에서 실행               | 사용자가 쓴 패턴 하나가 엔진을 몇 분씩 멈출 수 있다. `node:vm`의 timeout으로 100ms에 끊는다                                               |
| 009  | 한 번에 run 하나                             | 포트와 Broker를 공유하므로 동시 run은 결과를 섞는다                                                                                       |
