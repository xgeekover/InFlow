# Phase 0 — 실제 드라이버와 패키징 검증

검증일 2026-12-22. 목적은 설계를 확정하기 전에 "모든 드라이버가 패키징된 Electron 안의 Worker에서 실제 서버와 통신하는가"를 확인하는 것이다.

## 방법

`Main process → utilityProcess(Engine Host) → worker_threads(드라이버마다 하나)` 구조의 최소 앱을 만들고, electron-builder로 패키징한 **실행 파일**에서 드라이버별 왕복 통신을 실행했다. 한글 payload와 header 전달까지 비교했다.

실제 서버: Eclipse Mosquitto 2, PostgreSQL 17.12, MariaDB 11.8, SQL Server 2022, Oracle Database Free 23, Apache Kafka 4.1.0(KRaft). REST·TCP·WebSocket·OPC UA는 같은 앱 안에 서버를 띄워 왕복했다.

## 결과

| 대상                                         | Node 22 | Electron 45.8.2 (Linux, 패키징 전) | Linux x64 패키지  | Windows x64 패키지 (Wine 9) | macOS arm64 패키지 |
| -------------------------------------------- | ------- | ---------------------------------- | ----------------- | --------------------------- | ------------------ |
| SQLite (`node:sqlite`)                       | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| REST (`undici`)                              | 통과    | 통과                               | 통과              | 통과 ※                      | 미검증             |
| TCP / WebSocket (`ws`)                       | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| MQTT 5 (`mqtt`)                              | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| OPC UA (`node-opcua`, None + Basic256Sha256) | 통과    | 통과                               | 통과              | 통과 ※                      | 미검증             |
| PostgreSQL (`pg`)                            | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| MariaDB (`mysql2`)                           | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| SQL Server (`tedious`, TLS)                  | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| Oracle (`oracledb` Thin)                     | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| Kafka (`@platformatic/kafka`)                | 통과    | 통과                               | 통과              | 통과                        | 미검증             |
| Kafka (`kafkajs`)                            | 통과    | 통과(타이머 경고)                  | 통과(타이머 경고) | 제외                        | 제외               |

※ Wine 9에는 `TCP_KEEPCNT` 계열 소켓 옵션이 없어 연결 중 `setKeepAlive()`를 부르는 클라이언트가 `connect UNKNOWN`으로 실패한다. 옵션 호출만 막으면 통과하므로 Wine의 한계로 판단했다. **실제 Windows에서 실행한 결과는 아니다.**

macOS는 Linux에서 `.app` 생성까지 확인했다. 서명과 실행은 macOS가 있어야 하므로 미검증이다.

## 설계를 바꾼 발견

| 발견                                                                                                                                                                 | 결정                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Electron 45의 Node 24.24에 `node:sqlite`가 들어 있고 Worker에서 10만 건을 약 0.2~0.4초에 넣는다                                                                      | `better-sqlite3`(native)를 쓰지 않는다. ADR-003                                                       |
| `@confluentinc/kafka-javascript`는 NAN 기반 native라 Electron ABI마다 다시 빌드해야 한다. `kafkajs`는 2023-02 이후 배포가 없고 최신 Node에서 음수 타이머 경고를 낸다 | `@platformatic/kafka`(순수 JS + WASM CRC, 유지보수 중)를 쓴다. ADR-004                                |
| 남은 `.node` 파일은 `@node-rs/crc32`(선택 의존성, WASM 대체 있음)와 oracledb Thick 모드용뿐이다                                                                      | 패키지에서 `**/*.node`를 뺀다. 드라이버 전체가 순수 JS라 OS별 재빌드가 없다. ADR-005                  |
| electron-builder의 pnpm 의존성 수집이 실패하고 느린 대체 경로로 넘어간다. npm은 정상이다                                                                             | 이 프로젝트는 npm을 쓴다. ADR-006                                                                     |
| `utilityProcess` 안의 `worker_threads`가 asar 패키지와 `runAsNode=false` fuse에서 정상 동작한다                                                                      | 엔진을 utilityProcess에, 통신을 Worker에 둔다. ADR-001                                                |
| Drizzle 안정판(0.45)에는 `node:sqlite` driver가 없다. `sqlite-proxy`는 쓸 수 있다                                                                                    | Storage Worker 안에서 `sqlite-proxy`로 연결하고, Trace 대량 저장은 prepared statement를 쓴다. ADR-003 |

## 알려진 제약

- Oracle Thin 모드는 Oracle Database 12.1 이상만 지원한다. 11g 이하는 연결할 수 없다.
- Electron은 BoringSSL을 쓰므로 OpenSSL 전용 암호(예: MD4가 필요한 NTLM)는 동작하지 않을 수 있다. SQL Server는 SQL 인증만 지원 범위로 둔다.
