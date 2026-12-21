# plan-dsl: in-app alert policy

```
alert default dedupe=10m max=20/60m quiet=on mute=on
alert security.login dedupe=1m quiet=off mute=off
```

| Setting | Values | Default |
| --- | --- | --- |
| `dedupe` | `<minutes>m` | off |
| `max` | `<count>/<minutes>m` | unlimited |
| `quiet` | `on` / `off`: hold during the user's quiet hours | `on` |
| `mute` | `on` / `off`: whether the user may mute the type | `on` |

`parseInAppAlertPlan` rejects unknown or repeated settings and duplicate types
with the line number. Limits: 8 KB and 64 rules.

## Guards

`backend/src/lib/in_app_alert.ts` builds the checks. A guard is
`(alert, context) => reason | null`; `composeGuards` runs them in order and the
first reason wins, and `unless(predicate, guard)` skips one conditionally.
`guardsFromPlan(plan)` composes content, mute, quiet-hours, duplicate and rate
guards. `critical` alerts ignore quiet hours.

`createInAppAlerter({ guard, history, preferences, send })` runs the guard and
calls `send(userId, title, body, data)`, the signature of
`InAppChannel.send` in `services/notifications/channels/in-app.ts`. It logs one
`in_app_alert.sent`, `.suppressed` or `.failed` line with a counter; titles and
bodies are never logged.
