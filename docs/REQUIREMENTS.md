# 요구사항

## 1. 목적과 범위

ERP·MES·Robot·PLC·메시지 브로커·DB가 얽힌 산업 시스템의 통합을 한 PC에서 시험하는 Desktop 앱이다. 실제 서버가 없는 시스템은 Workbench가 대신 수행하고, 있는 시스템은 그대로 연결한다.

범위 밖: 프로젝트 일정·협업 기능, Kafka Broker 자체 구현, 클라우드 동기화, 사용자 계정.

## 2. 가장 중요한 세 가지 (Joon, 2026-12-22)

| ID  | 요구                                                                      | 확인 방법                                                                                                                             |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | Protocol Adapter 독립성. Kafka나 OPC UA를 더해도 E2E 엔진을 고치지 않는다 | 엔진 완성 뒤 두 Adapter를 추가한 commit에서 `src/engine` diff가 0줄. 의존성 규칙 테스트. 가짜 프로토콜 Adapter로 시나리오 실행 테스트 |
| K2  | 실제·가상 환경을 같은 인터페이스로 제어                                   | 같은 시나리오를 Real·Simulation·Hybrid에서 그대로 실행하는 테스트                                                                     |
| K3  | 실행 엔진과 UI 분리                                                       | 대량 실행 중 Renderer frame 지연과 Main process 응답시간 측정                                                                         |

## 3. 기능 요구사항

| ID  | 기능                         | 내용                                                                                              |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| F1  | Protocol Adapter             | REST, TCP, WebSocket, MQTT, OPC UA, DB(Oracle·MSSQL·MariaDB·PostgreSQL), Kafka                    |
| F2  | Interface Designer           | 시스템, 채널, 메시지 스키마(JSON·고정길이·구분자·텍스트), 인터페이스, 데이터 매핑 정의와 미리보기 |
| F3  | System Simulator             | 가상 REST·TCP·WebSocket·OPC UA Server, MQTT·Kafka Client. 규칙 응답, 주기 발행, 상태값            |
| F4  | 환경 모드                    | **Real / Simulation / Hybrid**. Hybrid는 시스템마다 실제·가상을 고른다. 환경 변수로 주소를 바꾼다 |
| F5  | E2E Engine                   | 순차·병렬·조건·반복, 재시도, 제한시간, 취소                                                       |
| F6  | **Visual Scenario Designer** | 노드 배치·연결, 속성 편집, 실시간 검사, 실행 상태 표시                                            |
| F7  | Message Trace                | Correlation ID 기반 전체 흐름, 구간 처리시간                                                      |
| F8  | Validation                   | 응답·스키마·데이터 정합성, 응답시간, 메시지 누락·중복·순서, DB 저장 결과(polling)                 |
| F9  | Fault Injection              | 지연, 유실, 단절·복구, 오류 데이터, 중복, 오류 응답                                               |
| F10 | Report                       | 실행 이력, HTML·Excel 보고서                                                                      |
| F11 | AI Assistant                 | 선택 기능. 꺼져 있어도 F1~F10이 모두 동작한다                                                     |

## 4. 비기능 요구사항

| ID  | 요구          | 기준                                                                                                                                 |
| --- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| N1  | Offline       | 외부 네트워크가 없는 상태에서 기동, Simulation 실행, 보고서 생성                                                                     |
| N2  | OS            | Windows x64, macOS arm64·x64, Linux x64                                                                                              |
| N3  | 자격증명 보호 | OS 키 저장소로 암호화. 보호 수단이 없으면 디스크에 쓰지 않고 이번 실행 동안만 메모리에 둔다. Renderer와 Trace에 평문이 나가지 않는다 |
| N4  | IPC 안전      | sandbox, contextIsolation, CSP, 채널 allowlist, 입력 스키마 검사, 발신 frame 확인                                                    |
| N5  | 대량 처리     | 10,000건 이상 메시지를 누락 없이 추적하고 UI가 멈추지 않는다                                                                         |
| N6  | 격리          | 드라이버 하나가 죽어도 앱과 다른 채널이 계속 동작한다                                                                                |
| N7  | i18n·접근성   | 한국어 기본, 영어. 키보드 조작, label, 대비                                                                                          |

## 5. 해석과 가정

- "Rust를 사용하지 않는다"는 프로젝트 코드와 배포물에 Rust를 두지 않는다는 뜻으로 해석했다. Vite·Tailwind CSS·Biome 같은 개발 도구 내부 구현은 해당하지 않는다.
- "DB 직접 연결"에는 가상 DB Server가 요구되지 않았다. 가상 모드의 DB 채널은 별도 시험 DB 접속 정보를 쓴다.
- MQTT·Kafka의 가상 시스템은 실제 Broker에 붙는 Client로 동작한다. 로컬 Broker는 `tools/local-env/compose.yaml`로 띄운다.
