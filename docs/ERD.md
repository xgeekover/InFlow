# ERD

SQLite 파일 하나(`<userData>/workbench.db`, WAL). Storage Worker만 접근한다. Schema 원본은 `src/host/storage/schema.ts`, migration은 `drizzle/`에 있다.

```mermaid
erDiagram
  systems ||--o{ channels : has
  systems ||--o{ interfaces : "source / target"
  channels ||--o{ interfaces : uses
  message_schemas ||--o{ interfaces : "request / response"
  message_schemas ||--o{ mappings : "source / target"
  scenarios ||--o{ runs : executed_as
  environments ||--o{ runs : in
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
  runs { text id PK; text scenario_id; text environment_id; text mode; text status; int started_at; int finished_at; json summary; json snapshot }
  step_results { int seq PK; text run_id FK; text node_id; int iteration; text status; int started_at; real duration_ms; json detail }
  trace_messages { int seq PK; text run_id; text correlation_id; text channel_id; text side; text direction; real ts; real duration_ms; text address; json headers; text payload; json faults }
  secrets { text id PK; text label; text ciphertext }
  settings { text key PK; json value }
```

- 정의(JSON 열)는 zod 모델로 읽고 쓸 때마다 검사한다. 화면이 항상 통째로 읽고 쓰는 값이라 열로 쪼개지 않았다.
- `runs.snapshot`에 실행 당시 시나리오와 환경을 남긴다. 나중에 시나리오를 고치거나 지워도 이력과 보고서가 그대로다. 그래서 `runs.scenario_id`에는 외래키를 걸지 않는다.
- Index: `trace_messages(run_id, seq)`, `trace_messages(correlation_id)`, `step_results(run_id, seq)`, `runs(started_at)`.
- run을 지우면 `step_results`와 `trace_messages`가 함께 지워진다(`ON DELETE CASCADE`).
