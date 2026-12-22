# IPC 계약

원본은 `src/shared/ipc.ts`다. 이 문서는 규칙과 목록을 설명한다.

## 규칙

1. Renderer는 `window.flowcraft.invoke(channel, payload)`와 `window.flowcraft.on(event, handler)`만 쓴다. preload는 목록에 있는 이름만 통과시킨다.
2. Main은 발신 frame의 origin이 앱 자신인지 확인하고, 채널별 zod schema로 payload를 검사한다. 실패하면 handler를 부르지 않는다.
3. 응답은 항상 `{ok:true, data}` 또는 `{ok:false, error:{code, message, issues?}}`다. stack trace는 보내지 않는다.
4. Main ↔ Engine Host는 `{id, method, params}` / `{id, ok, data|error}` / `{event, data}` 메시지다. Host ↔ Worker도 같은 RPC 형식을 쓴다.

## 채널

| 채널                                                                             | 처리 위치      | 내용                                                                        |
| -------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------- |
| `catalog.manifests`                                                              | Host           | 프로토콜 manifest 목록                                                      |
| `entity.list` / `entity.save` / `entity.remove`                                  | Host → Storage | systems, channels, schemas, interfaces, mappings, environments, scenarios   |
| `scenario.validate`                                                              | Host           | 그래프와 환경 검사 결과                                                     |
| `mapping.preview`, `schema.preview`                                              | Host           | 매핑·스키마 미리보기                                                        |
| `channel.test`                                                                   | Host           | 접속 확인                                                                   |
| `simulator.start` / `simulator.stop` / `simulator.list`                          | Host           | 가상 시스템 수동 제어                                                       |
| `run.start` / `run.cancel` / `run.list` / `run.get` / `run.steps` / `run.remove` | Host           | 실행, 이력, 단계 결과                                                       |
| `trace.query` / `trace.flows` / `trace.live`                                     | Host → Storage | 메시지 조회, Correlation별 흐름과 시간, 수동으로 켠 Simulator의 최근 메시지 |
| `report.export`                                                                  | Main + Host    | 저장 대화상자 뒤 HTML·Excel 생성                                            |
| `secret.save` / `secret.remove` / `secret.status`                                | Main           | 암호화 저장. **읽기 채널은 없다**                                           |
| `settings.get` / `settings.set`                                                  | Host           | 언어, 테마, AI 설정. 보내지 않은 항목은 그대로 둔다                         |
| `ai.models` / `ai.analyzeRun` / `ai.draftScenario`                               | Host           | AI가 켜져 있을 때만. 모델 목록, 실패 원인 분석, 시나리오 초안               |
| `sample.install`                                                                 | Host           | 샘플 불러오기                                                               |

## 이벤트 (Host → Renderer)

`run.progress`(노드 상태, 200ms 묶음), `run.finished`, `endpoint.status`, `host.status`
