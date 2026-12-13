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

명령 큐는 실행 중인 명령을 포함해 최대 8개이며, 대기 중인 명령은 등록 후 3초에 선행 명령의 완료 여부와 무관하게 `not-sent`로 종료하고 큐 슬롯을 즉시 반환한다. 만료된 명령은 FIFO 체인에 남더라도 실제 요청을 전송하지 않으며, 이후 명령은 실행 중인 선행 명령을 추월하지 않는다. 연결이 종료되면 대기 명령도 즉시 취소한다. 각 명령의 전체 deadline은 10초이고, 단계별 HTTP timeout과 전환 대기 timeout도 별도로 적용한다. 하나가 실패해도 queue tail은 다음 명령을 받을 수 있도록 항상 해제된다.

`/v1/presentation/active/{index}/trigger`와 group trigger는 숫자 index를 사용하므로, 현재 active presentation/arrangement를 확인할 수 없는 상태에서는 실행하지 않는다. cue UUID가 runtime에 존재하지 않는 경우에는 group occurrence, slide offset, 인접 cue, 내용 fingerprint를 보조 증거로만 사용하고, ambiguity를 임의로 해소하지 않는다.

Output layer가 `null`이거나 `slide !== true`인 경우에는 active cue/group 같은 index 기반 명령을 실행하지 않는다. 화면은 마지막 canonical 상태를 유지할 수 있지만, 표시용 placeholder나 stale query data를 live command의 identity로 사용하지 않는다.

Controller와 Remote는 Provider 수명의 동일한 arrangement transition verifier를 공유한다. canonical output context가 바뀌면 transition generation을 올리고 query identity에도 포함해 이전 context의 cached verified data가 새 item의 command target이 되지 않게 한다. UUID가 같은 item 전환에서는 직전 verified fingerprint와 다른 active payload가 안정적으로 반복 관측되어야 새 arrangement를 검증한다. 이전 fingerprint가 계속 돌아오면 횟수와 관계없이 미검증으로 유지하며, 두 arrangement의 fingerprint까지 같으면 API가 item/arrangement identity를 주지 않는 한 live numeric cue/group command를 fail-safe로 막는다. presentation UUID가 달라졌고 active response가 새 UUID를 명시하면 그 UUID 변화 자체를 transition evidence로 사용한다. placeholder 또는 검증 전 snapshot은 화면에 남길 수 있지만 group/cue 명령에는 사용할 수 없다. root React Query cache의 raw snapshot과 playlist detail이 보강된 session state가 다를 때에는 output identity가 같은 경우에만 보강 정보를 합쳐 명령 검증에 사용한다.

각 command 실행에는 enqueue 시점부터의 10초 absolute deadline이 있다. 큐 대기, 상태 재조회, 전환 확인, 최종 검증, 실제 trigger 요청 모두 같은 AbortSignal을 사용하며 deadline 이후에는 trigger하지 않고 pending을 해제한다. 명령 완료마다 canonical reconciliation은 한 번만 예약하고, 겹친 완료는 마지막 수렴 read로 coalesce한다.

### Command outcome and partial execution

An HTTP trigger is never retried automatically. A transport failure or 5xx after dispatch is classified as an unknown execution outcome; a 4xx is an explicit HTTP error, not proof that the device state remained unchanged. A successful playlist activation response followed by a failed cue phase is reported as a partial success, with the underlying error preserved. Reconciliation reads the current device output; it does not roll back or replay a command. Cancellation before dispatch is distinct from cancellation after dispatch. These classifications do not provide a transactional device guarantee.

## v0.2.1 command integrity
The native Go HTTP/1 transport uses a fresh connection for each mutating GET, separate from the pooled read transport. A real TCP response-loss regression checks that the mutation is not replayed by Go. This does not prove exactly-once execution by external proxies, browsers, or ProPresenter. Unknown and partial outcomes invalidate already queued commands; the operator must inspect the actual output and explicitly acknowledge before resuming. Arrangement history rejects a known fingerprint from a different context, invalidates verification on a contradictory observation, and permits return to a previously verified context after clear. Unseen stale payloads and identical arrangement identities remain fundamentally ambiguous without stronger API evidence.

## v0.2.2 native command overlap
The native proxy admits only one output-changing HTTP request at a time across paired clients. Concurrent mutation requests are rejected with HTTP 409 before forwarding; read requests remain available. Rejected commands are not queued or retried. This guard is scoped to a single native proxy process and one HTTP request, not a multi-request operation. It cannot prevent interleaving between playlist activation and cue trigger, direct API clients, external controllers, or effects applied by ProPresenter after a lost response. The browser's uncertain-outcome block is local to its session. Prefer one active operator until an atomic cross-client command protocol is validated.
