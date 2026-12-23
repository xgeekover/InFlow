# Phase와 완료 Gate

각 Phase는 요구사항 → 설계 → 구현 → 시험 → 정리 → Gate 순서로 진행한다. 실패하면 원인 분석 → 수정 → 재검증을 반복한다. 공통 Gate는 `typecheck`, `lint`, `test`, `build` 통과다. 증거는 [VERIFICATION](VERIFICATION.md)과 [PERFORMANCE](PERFORMANCE.md)에 있다.

## InLoop 2.3.0

이름을 InLoop로 바꾸고, macOS에서 처음 OPC UA에 연결할 때 오래 걸리던 것을 고쳤다. Gate는 공통 Gate, 통합·화면 시험 전체, InFlow와 FlowCraft 자료 이어 쓰기, GitHub Actions의 Windows·macOS·Linux 패키지 자체 점검이다. 결과는 [VERIFICATION](VERIFICATION.md)에 있다.

## InFlow 2.2.1

고른 로고(합류)를 앱 아이콘, 작업 표시줄 아이콘, 메뉴, 시작 화면, 설치 파일에 넣었다. 원본 그림은 `build/brand`에 있다. Gate는 공통 Gate, 통합·화면 시험 전체, 패키지마다 들어간 아이콘 확인, Linux 패키지 자체 점검이다. 결과는 [VERIFICATION](VERIFICATION.md)에 있다.

## InFlow 2.2.0

모든 화면을 창 크기에 맞추고, 한국어와 영어 모두에서 확인하고, 처음 언어를 설치할 때 정하게 했다. Gate는 공통 Gate, 통합·화면 시험 전체, 두 언어와 창 크기 5개에서 모든 화면의 배치 시험, Wine에서 설치 파일의 언어 선택, 독립 리뷰다. 결과는 [VERIFICATION](VERIFICATION.md)에 있다.

## InFlow 2.1.0

이름을 InFlow로 바꾸고 다크를 기본 테마로 했다. Gate는 공통 Gate, 통합·화면 시험 전체, FlowCraft 2.0.0 자료 이어 쓰기, Linux 패키지 자체 점검이다. 결과는 [VERIFICATION](VERIFICATION.md)에 있다.

## FlowCraft 2.0.0

| Phase | 내용                      | 완료 Gate                                                                                                            | 결과                                    |
| ----- | ------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| P0    | 아키텍처·기술 검증        | 두 엔진 분리, Bounded Queue·Backpressure, 실제·가상 혼합을 작은 시제품으로 먼저 확인. 스트림 10,000건/초 가능성 측정 | 통과                                    |
| P1    | Desktop 기반              | 전용 프로세스 기동·통신·재시작, 1.0.0 자료 가져오기, 자원 한도 설정                                                  | 통과                                    |
| P2    | Visual Designer           | 업무 흐름·스트림·시나리오를 화면에서 그려 저장하고 실행하는 Playwright 시험                                          | 통과                                    |
| P3    | Workflow Runtime          | 이어 하기, 한도, 하위 흐름, 스케줄, 강제 종료 시험. 200개/초, 동시 500개                                             | 통과                                    |
| P4    | Integration Adapter       | 프로토콜마다 실제 서버 왕복, 묶음 처리, 스트림 입력. 엔진이 프로토콜 이름을 모름                                     | 통과                                    |
| P5    | System Simulator          | 설비 수십 대의 라인, 고장·불량·막힘, 허가 대기, 같은 seed로 재현                                                     | 통과                                    |
| P6    | Event Stream · Kafka      | 강제 종료 뒤 유실 0, 재처리, DLQ, Backpressure, partition 나눠 읽기                                                  | 통과                                    |
| P7    | E2E Engine                | 실제 Kafka·DB와 가상 시스템을 섞은 시나리오, 라인·스트림·부하를 단계로 실행, 정합성 확인                             | 통과                                    |
| P8    | Load Test · Fault · Trace | 유실·중복을 번호로 셈, 단계별 부하, 실행 중 장애 주입, 엔진을 넘는 Correlation                                       | 통과                                    |
| P9    | Validation · Report · AI  | 보고서를 다시 읽어 값 비교, Plugin 설치·사용, AI를 끈 상태로 전체 동작                                               | 통과                                    |
| P10   | 안정화 · 배포             | 모든 엔진 30분 동시 가동, 3개 OS 패키지, 패키지 자체 점검, 독립 리뷰와 수정분 재검토                                 | 통과 (실제 Windows·macOS 실행은 미검증) |

사용자가 정한 Phase 번호와 이름을 따랐다. 실제 작업 순서에서는 Adapter를 Workflow Runtime보다 먼저, Event Stream을 Simulator보다 먼저 끝냈다. 앞의 것이 뒤의 것에 필요했기 때문이다.

## 1.0.0 (MES Integration Workbench)

| Phase | 내용                                              | 완료 Gate                                                                          |
| ----- | ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 0     | 실제 드라이버·패키징 검증                         | 패키징된 실행 파일의 Worker에서 모든 드라이버가 실제 서버와 왕복. 결과로 설계 확정 |
| 1~5   | 문서, core, Adapter, Simulator, Scenario Engine   | 단위·통합 시험, 실제·가상에 같은 시험                                              |
| 6     | Kafka·OPC UA 추가                                 | 실제 Broker·보안 OPC UA 왕복, `src/engine` 변경 0줄                                |
| 7~9   | 화면, 세 모드, 보고서, AI, 부하·복구·보안·Offline | Playwright, 보고서 값 비교, 독립 리뷰                                              |
