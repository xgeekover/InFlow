# ERD

SQLite는 설정, 정의, 이력, 측정값을 위한 저장소다. `<userData>/flowcraft.db`(WAL) 하나를 Storage Worker만 접근한다. 스트림이 쓰는 이벤트 저장소는 아래 2절의 별도 파일이다. Schema 원본은 `src/host/storage/schema.ts`, migration은 `drizzle/`에 있다.

## 1. flowcraft.db

```mermaid
erDiagram
  systems ||--o{ channels : has
  systems ||--o{ interfaces : "source / target"
  channels ||--o{ interfaces : uses
  message_schemas ||--o{ interfaces : "request / response"
  message_schemas ||--o{ mappings : "source / target"
  scenarios ||--o{ runs : executed_as
  workflows ||--o{ runs : executed_as
  pipelines ||--o{ runs : executed_as
  lines ||--o{ runs : executed_as
  load_tests ||--o{ runs : executed_as
  environments ||--o{ runs : in
  runs ||--o| snapshots : "as it was"
  runs ||--o{ run_state : remembers
  runs ||--o{ step_results : has
  runs ||--o{ trace_messages : has
  secrets ||--o{ channels : "referenced by config"

  systems { text id PK; text name; text role; text description }
  channels { text id PK; text system_id FK; text name; text protocol; json real_config; json virtual_config; json codec; json correlation; json behavior }
  message_schemas { text id PK; text name; text format; json definition }
  interfaces { text id PK; text name; text source_system_id FK; text target_system_id FK; text channel_id FK; json definition }
  mappings { text id PK; text name; text source_schema_id FK; text target_schema_id FK; json rules }
  environments { text id PK; text name; text mode; json bindings; json variables }
  scenarios { text id PK; text name; text description; json graph; json variables; int timeout_ms }
  workflows { text id PK; text name; json definition }
  pipelines { text id PK; text name; json definition }
  lines { text id PK; text name; json definition }
  load_tests { text id PK; text name; json definition }
  runs { text id PK; text kind; text origin; text scenario_id; text environment_id; text mode; text status; int started_at; int finished_at; json summary; text snapshot_id }
  snapshots { text id PK; json data }
  run_state { text run_id PK; text key PK; blob value }
  metrics { text subject PK; int ts PK; json data }
  step_results { int seq PK; text run_id FK; text node_id; int iteration; text status; int started_at; real duration_ms; json detail }
  trace_messages { int seq PK; text run_id; text correlation_id; text channel_id; text side; text direction; real ts; real duration_ms; text address; json headers; text payload; json faults }
  secrets { text id PK; text label; text ciphertext }
  settings { text key PK; json value }
```

- 정의(JSON 열)는 zod 모델로 읽고 쓸 때마다 검사한다. 화면이 항상 통째로 읽고 쓰는 값이라 열로 쪼개지 않았다.
- `runs.kind`가 시나리오, 업무 흐름, 스트림, 라인, 부하 시험을 구분한다. 이력과 보고서는 하나의 표를 쓴다. `scenario_id`는 1.0.0에서 온 이름이고, 어느 종류든 실행한 정의의 ID다.
- `snapshots`에 실행 당시 정의를 남긴다. 같은 내용은 한 번만 저장한다. 정의를 고치거나 지워도 이력이 그대로라서 `runs.scenario_id`에는 외래키를 걸지 않는다.
- `run_state`는 업무 흐름이 끝낸 단계의 결과다. AES-256-GCM으로 암호화하고, 성공하면 지운다.
- `metrics`는 1초 값을 솎아서 저장하고 정한 날짜가 지나면 지운다.
- run을 지우면 단계 결과, 메시지, 상태가 함께 지워진다(`ON DELETE CASCADE`).

## 2. streams/<스트림>.db

스트림마다 파일 하나다. 처리량이 큰 쓰기가 이력과 잠금을 다투지 않는다. 스트림을 지우면 파일도 지운다. 형식은 `src/stream/store.ts`에 있다.

| 내용        | 쓰임                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------ |
| inbox       | 한 번만 오는 이벤트. 처리한 뒤에도 보관 시간 동안 남겨 다시 처리할 수 있다                 |
| positions   | partition마다 끝난 위치                                                                     |
| dead        | DLQ. 이벤트, 이유, 실패한 단계, 시도 횟수                                                   |
| seen        | 중복 제거 노드가 기억하는 키                                                                |

이벤트 본문은 다시 처리하려면 원본이 필요해서 가리지 않고 저장한다. 같은 PC의 다른 사용자가 읽지 못하도록 OS의 사용자 폴더 안에 둔다. header의 인증 값은 가린다.

## 3. 1.0.0에서 가져오기

처음 시작할 때 `flowcraft.db`가 없고 `MES Integration Workbench/workbench.db`가 있으면 복사해서 migration을 적용한다. 원본은 읽기만 한다. 비밀번호 암호문도 복사되지만 OS 저장소가 앱마다 열쇠를 나누는 경우 다시 입력해야 한다. 복사하지 못하면 이유를 알리고 새 자료로 시작한다.
