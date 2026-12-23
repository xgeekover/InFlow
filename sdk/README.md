# FlowCraft Plugin SDK

Plugin은 새 프로토콜 하나를 더한다. 더한 프로토콜은 시나리오, 업무 흐름, 스트림, 가상 시스템, 부하 시험에서 내장 프로토콜과 똑같이 쓰인다. 앱이나 엔진 코드는 고치지 않는다.

## 구성

폴더 하나에 파일 두 개다.

| 파일          | 내용                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------- |
| `plugin.json` | 이름, 설정 양식, 작업 목록. 데이터라서 켜기 전에는 Plugin의 코드가 하나도 실행되지 않는다 |
| `index.mjs`   | `export default { createClient, createSimulator?, createLog? }`                           |

파일 하나에 모든 코드가 들어 있어야 한다. 다른 파일은 설치할 때 복사하지 않는다. 외부 package를 쓰면 bundler로 하나로 묶는다. Node.js 내장 module은 쓸 수 있다.

[examples/modbus](examples/modbus)가 외부 의존성 없는 완성 예제다. 형식은 [plugin.d.ts](plugin.d.ts)에 있다.

## plugin.json

```json
{
  "name": "modbus",
  "version": "1.0.0",
  "label": "Modbus TCP",
  "entry": "index.mjs",
  "adapter": {
    "simulator": "server",
    "payload": "native",
    "reply": "return",
    "clientFields": [{ "key": "host", "label": { "ko": "주소", "en": "Host" }, "type": "string", "required": true }],
    "operations": [{ "name": "read", "label": { "ko": "읽기", "en": "Read" }, "actors": ["peer"], "hasPayload": false }]
  },
  "peer": { "host": "127.0.0.1", "port": "{{port}}" }
}
```

| 항목              | 뜻                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `name`            | 소문자·숫자·`-`. 프로토콜 이름은 `x-<name>`이 된다                                                          |
| `simulator`       | `server` 가상 시스템이 포트를 연다 · `client` broker에 붙는다 · `none` 없음                                 |
| `sharedMedium`    | 실제 시스템이 받는 메시지도 옆에서 볼 수 있다(broker)                                                       |
| `headers`         | header를 실어 보낼 수 있다. Correlation ID가 header로 간다                                                  |
| `payload`         | `bytes` 앱이 인코딩한 byte를 준다 · `native` 값을 그대로 준다                                               |
| `reply`           | `return` 응답이 요청의 결과다 · `send` 응답도 새 메시지다                                                   |
| `systemOperation` | 규칙 응답과 주기 발행이 쓰는 작업                                                                           |
| `source`          | 스트림의 입력으로 쓸 때만. `kind`는 `log`(다시 읽을 수 있음), `push`(한 번만 옴), `poll`(물어봄)            |
| `peer`            | 가상 서버 설정에서 그 서버에 붙는 client 설정을 만든다                                                      |
| 필드의 `type`     | `string` `text` `number` `boolean` `select` `secret`. `secret`은 OS 저장소로 암호화되고 실행 때만 전달된다 |

## 지켜야 할 것

1. `open()`이 끝나면 쓸 수 있어야 한다. 실패하면 예외를 던진다.
2. 연결이 끊기면 `ctx.lost(이유)`를 부른다. 다시 연결하는 일은 앱이 한다.
3. `execute`는 `signal`이 끝나면 멈춘다. 예외의 `code`가 `ECONNREFUSED`, `ECONNRESET` 같은 연결 오류면 스트림은 이벤트를 버리지 않고 다시 연결할 때까지 기다린다. 그 밖의 예외는 그 이벤트의 실패로 세고, 재시도 뒤 DLQ에 둔다.
4. `push` 입력은 `await ctx.receive(...)`가 끝난 뒤에만 보낸 쪽에 확인을 준다. 그전에는 디스크에 저장되지 않았다. `ctx.paced`가 있으면 끝나지 않은 `receive`가 많을 때 소켓 읽기를 멈춘다. 그렇게 멈추는 Plugin은 `source.paces: true`로 적는다. 적지 않으면 자리가 없을 때 `status: "503"`이 돌아오므로 보낸 쪽에 알려야 한다.
5. `log`의 `position`은 숫자이고 partition 안에서 항상 커져야 한다. 처음 연 위치도 저장해야 재연결 때 빠지는 것이 없다.

## 설치와 보안

**설정 → Plugin → 폴더에서 설치**. 설치하면 꺼진 상태로 복사되고, 켜야 실행된다.

- Plugin 코드는 앱과 같은 권한으로 실행된다. **믿을 수 있는 것만 설치한다.** Worker 분리는 오류를 가두기 위한 것이지 보안 경계가 아니다.
- 설치한 뒤 파일이 바뀌면 SHA-256이 달라 실행되지 않는다. 고친 뒤에는 다시 설치한다.
- 접속마다 별도 Worker에서 돌므로 Plugin이 죽어도 그 접속만 끝난다.
