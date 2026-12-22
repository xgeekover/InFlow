# Phase와 완료 Gate

각 Phase는 Gate를 통과해야 merge한다. 실패하면 원인 분석 → 수정 → 재검증을 반복한다. 공통 Gate: `typecheck`, `lint`, `test`, `build` 통과.

| Phase | 내용                                                 | 완료 Gate                                                                          |
| ----- | ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 0     | 실제 드라이버·패키징 검증                            | 패키징된 실행 파일의 Worker에서 모든 드라이버가 실제 서버와 왕복. 결과로 설계 확정 |
| 1     | 요구사항·설계·계약·전략 문서, 골격                   | 문서 6종, 빈 앱 빌드                                                               |
| 2     | core 규칙, 모델, Storage, IPC, Worker RPC            | core unit test, migration, 자격증명 암호화 테스트                                  |
| 3     | REST·TCP·WebSocket·MQTT·DB Adapter                   | 실제 서버 왕복 테스트                                                              |
| 4     | Endpoint Runtime, Simulator, Channel Port, 장애 주입 | 같은 테스트를 실제·가상에 실행                                                     |
| 5     | Scenario Engine, Trace, Validation                   | 순차·병렬·조건·반복, 누락·중복 검출, 가짜 프로토콜 실행                            |
| 6     | Kafka·OPC UA 추가                                    | 실제 Broker·보안 OPC UA 왕복, **`src/engine` diff 0줄**                            |
| 7     | 화면, Visual Scenario Designer, 세 모드              | Playwright로 작성→실행→Trace                                                       |
| 8     | HTML·Excel 보고서, AI Assistant                      | 파일을 다시 읽어 값 비교, AI 끈 상태로 전체 동작                                   |
| 9     | 부하·복구·보안·Offline·3개 OS                        | `VERIFICATION.md`의 모든 항목이 통과 또는 사유가 적힌 미검증, 독립 리뷰 통과       |
