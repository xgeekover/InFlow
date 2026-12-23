# IPC 계약

원본은 `src/shared/ipc.ts`다. 이 문서는 규칙과 목록을 설명한다.

## 규칙

1. Renderer는 `window.flowcraft.invoke(channel, payload)`와 `window.flowcraft.on(event, handler)`만 쓴다. preload는 목록에 있는 이름만 통과시킨다.
2. Main은 발신 frame의 origin이 앱 자신인지 확인하고, 채널별 zod schema로 payload를 검사한다. 실패하면 handler를 부르지 않는다.
3. 응답은 항상 `{ok:true, data}` 또는 `{ok:false, error:{code, message, issues?}}`다. stack trace는 보내지 않는다.
4. Main ↔ Engine은 `{id, method, params}` / `{id, ok, data|error}` / `{event, data}` 메시지다. Engine ↔ Worker도 같은 RPC 형식을 쓴다. Engine ↔ Data, Engine ↔ Runs는 Main이 건네준 MessagePort로 직접 통신하고 Main을 거치지 않는다.

## 채널

| 채널                                                                                       | 내용                                                                                                             |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `catalog.manifests`                                                                        | 프로토콜 목록과 설정 양식                                                                                         |
| `entity.list` · `save` · `remove`                                                          | 시스템, 채널, 스키마, 인터페이스, 매핑, 환경, 시나리오, 업무 흐름, 스트림, 라인, 부하 시험                        |
| `flow.validate`                                                                            | 시나리오, 업무 흐름, 스트림의 그래프와 환경 검사                                                                  |
| `mapping.preview`, `schema.preview`, `schedule.preview`                                    | 매핑·스키마 미리보기, 스케줄의 다음 실행 시각                                                                     |
| `channel.test`                                                                             | 접속 확인                                                                                                         |
| `simulator.start` · `stop` · `list`                                                        | 가상 시스템 수동 제어                                                                                             |
| `run.start` · `watch` · `cancel` · `list` · `get` · `steps` · `remove`                     | 시나리오 실행과 모든 종류의 이력. `watch`한 실행만 노드 상태를 화면으로 보낸다                                    |
| `workflow.start` · `retry`                                                                 | 업무 흐름 실행, 실패한 단계부터 다시 하기                                                                         |
| `pipeline.start` · `stop` · `fault`                                                        | 스트림. `sinceTs`를 주면 그 시각부터 다시 처리, `drain`은 남은 것을 모두 처리하고 멈춤                             |
| `dlq.list` · `retry` · `remove`                                                            | 처리하지 못한 이벤트                                                                                              |
| `line.start` · `stop`, `load.start` · `stop`                                               | 가상 라인, 부하 시험                                                                                              |
| `monitor.now`, `monitor.history`                                                           | 현재 상태, 지난 측정값                                                                                            |
| `trace.query` · `flows` · `live`                                                           | 메시지 조회, Correlation별 흐름, 수동으로 켠 가상 시스템의 최근 메시지                                            |
| `report.export`                                                                            | 저장 대화상자 뒤 HTML·Excel. 경로는 Main만 안다                                                                   |
| `plugin.list` · `install` · `enable` · `remove`                                            | `install`은 Main이 폴더 대화상자와 확인을 띄운다. 화면이 경로를 줄 수 없다                                        |
| `files.choose`                                                                             | 파일 단계가 쓸 폴더. 대화상자로만 바꾼다                                                                          |
| `secret.save` · `remove` · `status`                                                        | 암호화 저장. **읽기 채널은 없다**                                                                                 |
| `settings.get` · `set`                                                                     | 언어, 테마, AI, 실행 한도, 배경 실행. 보내지 않은 항목은 그대로 둔다                                              |
| `ai.models` · `analyzeRun` · `draft`                                                       | AI가 켜져 있을 때만                                                                                               |
| `sample.install`                                                                           | 샘플 불러오기                                                                                                     |

## 이벤트 (Engine → Renderer)

`monitor`(1초마다 전체 상태), `run.progress`(보고 있는 실행의 노드 상태, 200 ms 묶음), `run.finished`, `workflow.schedule`·`pipeline.problem`(혼자 시작하지 못한 것), `settings.changed`, `endpoint.status`, `host.status`
