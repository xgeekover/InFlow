# 테스트 전략

| 층          | 도구                 | 대상                                                                          | 실행                                           |
| ----------- | -------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| Unit        | Vitest               | core 규칙, 그래프 실행, 장애 파이프라인, 의존성 방향, IPC 검사                | `npm test`                                     |
| Integration | Vitest + Docker      | Adapter ↔ 실제 서버, Host ↔ Worker, SQLite, Real·Simulation·Hybrid, 부하·복구 | `npm run env:up` 뒤 `npm run test:integration` |
| E2E         | Playwright(Electron) | 화면에서 시나리오 작성·실행·Trace·보고서                                      | `npm run test:e2e`                             |
| Package     | `--self-check`       | 패키징된 실행 파일의 기동, Worker, 드라이버, 실제 접속, Offline               | `node tools/self-check.mjs <exe>`              |

원칙

- 실제 서버가 필요한 테스트는 서버가 없으면 **건너뛰지 않고 실패**한다. 건너뛴 것을 통과로 착각하지 않기 위해서다.
- 엔진 테스트는 등록되지 않은 가짜 프로토콜로 실행해 엔진이 특정 프로토콜에 기대지 않는지 함께 확인한다.
- 시간에 기대는 테스트는 고정 대기 대신 조건을 기다린다.
- 환경 때문에 못 한 검증은 `VERIFICATION.md`에 이유와 대체 테스트를 적는다.
