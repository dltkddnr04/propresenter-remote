# ProPresenter command safety model

모든 출력 변경 명령은 `ProPresenterSessionProvider`의 FIFO command service를 통해서만 실행한다. HTTP 204는 “요청을 받았다”는 뜻이지, 클라이언트가 다음 상태를 예측해도 된다는 뜻이 아니다. 명령 뒤 canonical polling/refetch가 실제 상태를 다시 반영한다.

| 명령 | 대상 식별 | 실행 전 확인 | 전환 확인 | 실패 시 동작 |
| --- | --- | --- | --- | --- |
| Next / Previous | ProPresenter의 상대 cue | 별도 index 예측 없음 | canonical reconciliation | bounded queue, 오래된 입력 거부 |
| active presentation cue | presentation ID + arrangement cue index | fresh slide output, position 재확인 | 후속 canonical poll | stale position이면 실행하지 않음 |
| inactive playlist cue | playlist ID/item ID/index + presentation ID + arrangement evidence | item activation, playlist/position 확인 | active payload UUID 또는 arrangement fingerprint 안정화 | ambiguity/timeout은 cue를 실행하지 않고 partial success를 표시 |
| playlist item | playlist ID + playlist item index | endpoint가 대상 item을 직접 지정 | 후속 canonical poll | command error만 기록하고 연결 상태는 유지 |
| Library cue | library ID + presentation ID + cue index | library-scoped endpoint가 대상을 지정 | 후속 canonical poll | command error, 다음 명령은 계속 가능 |
| active group | active presentation ID + playlist item identity + arrangement fingerprint + group key/index | fresh slide output과 동일 generation 확인 | 후속 canonical poll | stale/placeholder group은 disabled 또는 거부 |

명령 큐는 최대 8개이며, 대기 중인 명령은 3초가 지나면 실행하지 않는다. 각 명령의 전체 deadline은 10초이고, 단계별 HTTP timeout과 전환 대기 timeout도 별도로 적용한다. 하나가 실패해도 queue tail은 다음 명령을 받을 수 있도록 항상 해제된다.

`/v1/presentation/active/{index}/trigger`와 group trigger는 숫자 index를 사용하므로, 현재 active presentation/arrangement를 확인할 수 없는 상태에서는 실행하지 않는다. cue UUID가 runtime에 존재하지 않는 경우에는 group occurrence, slide offset, 인접 cue, 내용 fingerprint를 보조 증거로만 사용하고, ambiguity를 임의로 해소하지 않는다.

Output layer가 `null`이거나 `slide !== true`인 경우에는 active cue/group 같은 index 기반 명령을 실행하지 않는다. 화면은 마지막 canonical 상태를 유지할 수 있지만, 표시용 placeholder나 stale query data를 live command의 identity로 사용하지 않는다.
