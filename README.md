# MES Integration Workbench

ERP·MES·Robot·PLC·DB·메시지 브로커 통합을 한 PC에서 시험하는 Desktop 앱. 인터넷 없이 동작한다.

- **Protocol**: REST, TCP, WebSocket, MQTT, OPC UA, Kafka, PostgreSQL, MariaDB/MySQL, SQL Server, Oracle
- **환경 모드**: Real(전부 실제) · Simulation(전부 가상) · Hybrid(시스템별 선택). 시나리오는 바꾸지 않는다.
- **Scenario Designer**: 노드를 놓고 이어 순차·병렬·조건·반복 흐름을 만든다.
- **검증**: 응답, 스키마, 응답시간, 누락·중복·순서, DB 저장 결과
- **Fault Injection**: 지연, 단절, 오류, 유실, 중복, 데이터 손상
- **Trace와 보고서**: Correlation ID 흐름, HTML·Excel
- **AI Assistant**: 선택 기능. 꺼도 나머지가 모두 동작한다.

## 바로 써 보기

설치·실행 방법은 [docs/RUN_GUIDE.md](docs/RUN_GUIDE.md)에 있다. 첫 화면의 **샘플 공장 불러오기**를 누르고 **실행**하면 가상 ERP·MES·Robot·PLC로 전체 흐름이 돈다.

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
```

## 문서

| 문서                                               | 내용                         |
| -------------------------------------------------- | ---------------------------- |
| [REQUIREMENTS](docs/REQUIREMENTS.md)               | 요구사항과 범위              |
| [ARCHITECTURE](docs/ARCHITECTURE.md)               | 프로세스, 모듈, 보안, ADR    |
| [ERD](docs/ERD.md)                                 | 저장 구조                    |
| [IPC_CONTRACT](docs/IPC_CONTRACT.md)               | 화면과 엔진 사이의 계약      |
| [TEST_STRATEGY](docs/TEST_STRATEGY.md)             | 테스트 전략                  |
| [PHASE_GATES](docs/PHASE_GATES.md)                 | Phase별 완료 Gate            |
| [PHASE0_VERIFICATION](docs/PHASE0_VERIFICATION.md) | 드라이버·패키징 사전 검증    |
| [VERIFICATION](docs/VERIFICATION.md)               | 최종 검증 결과와 미검증 항목 |
| [RUN_GUIDE](docs/RUN_GUIDE.md)                     | 설치, 실행, 실제 시스템 연결 |

라이선스는 아직 정하지 않았다(`UNLICENSED`).
