# FlowCraft

업무 자동화, 실시간 이벤트 처리, 산업 시스템 E2E 테스트를 한 PC에서 하는 Desktop 앱. 인터넷 없이 동작한다.

| 기능                    | 내용                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 업무 흐름               | DB 조회, 파일, API 호출, 변환, 조건, 반복, 병렬, 스케줄을 노드로 이어 실행한다. 앱이 꺼져도 끊긴 단계부터 이어 간다             |
| 이벤트 스트림           | Kafka·MQTT·TCP·WebSocket·REST·OPC UA·DB에서 계속 읽어 거르고, 바꾸고, 집계해 보낸다. 이벤트마다 업무 흐름을 만들지 않는다       |
| E2E 시나리오            | 실제 시스템과 가상 시스템을 섞어 전체 흐름과 데이터 정합성을 확인한다. 시나리오를 고치지 않고 Real·Simulation·Hybrid를 바꾼다   |
| 가상 라인               | 설비, Robot, Conveyor, 검사, Buffer 수십 대가 함께 움직이며 신호를 낸다                                                         |
| 부하 시험               | 단계별 속도로 채널이나 업무 흐름에 부하를 주고 유실, 중복, P95/P99를 잰다                                                       |
| Trace · Fault Injection | Correlation ID로 전체 흐름을 잇고, 지연·단절·유실·중복·손상·오류를 넣는다                                                       |
| 현황 · 보고서           | EPS, Queue Depth, Lag, CPU, Memory, Worker를 실시간으로 보고 HTML·Excel로 남긴다                                                |
| Plugin · AI             | 폴더 하나로 프로토콜을 더한다. AI Assistant는 선택이고 꺼도 나머지가 모두 동작한다                                              |

**Protocol**: REST, TCP, WebSocket, MQTT, OPC UA, Kafka, PostgreSQL, MariaDB/MySQL, SQL Server, Oracle

## 바로 써 보기

설치와 실행은 [docs/RUN_GUIDE.md](docs/RUN_GUIDE.md)에 있다. 첫 화면에서 **샘플 공장 불러오기**를 누르면 가상 ERP·MES·Robot·PLC와 조립 라인이 서버 없이 돌아간다.

## 개발

Node.js 22.18 이상(CI는 24)과 npm을 쓴다.

```bash
npm ci
npm run dev                # 개발 실행
npm run typecheck && npm run lint && npm test
npm run env:up             # Kafka·MQTT·DB 4종 (Docker)
npm run test:integration   # 실제 서버 왕복
npm run build && npm run test:e2e
npm run package:linux      # package:win, package:mac
node tools/self-check.mjs  # 패키지된 앱 자체 점검
node tools/perf/combined.ts 60   # 모든 엔진 동시 실행과 유실 확인
```

## 문서

| 문서                                               | 내용                                 |
| -------------------------------------------------- | ------------------------------------ |
| [REQUIREMENTS](docs/REQUIREMENTS.md)               | 요구사항, 범위, 성능 목표, 가정      |
| [ARCHITECTURE](docs/ARCHITECTURE.md)               | 프로세스, 엔진, 전달 보장, 보안, ADR |
| [ERD](docs/ERD.md)                                 | 저장 구조                            |
| [IPC_CONTRACT](docs/IPC_CONTRACT.md)               | 화면과 엔진 사이의 계약              |
| [TEST_STRATEGY](docs/TEST_STRATEGY.md)             | 테스트 전략                          |
| [PHASE_GATES](docs/PHASE_GATES.md)                 | Phase별 완료 Gate와 결과             |
| [PHASE0_VERIFICATION](docs/PHASE0_VERIFICATION.md) | 드라이버·패키징 사전 검증            |
| [PERFORMANCE](docs/PERFORMANCE.md)                 | 성능 목표와 측정 결과                |
| [VERIFICATION](docs/VERIFICATION.md)               | 최종 검증 결과와 미검증 항목         |
| [RUN_GUIDE](docs/RUN_GUIDE.md)                     | 설치, 실행, 실제 시스템 연결, 제한   |
| [Plugin SDK](sdk/README.md)                        | 프로토콜 추가                        |

라이선스는 아직 정하지 않았다(`UNLICENSED`).
