# MQTT session recreation

MQTT session recreation, on by default since 3.43.0, adds correlated-silence recovery and preventive
refresh to the plugin's default recovery. Each replacement uses a fresh client
with a random id.

`enableMqttSessionRecovery` defaults to true. Turn it off in the advanced plugin
settings or with `false` in config.json and restart the child bridge to get
3.42's recovery instead: three consecutive V1 cloud timeouts with the same link
up restart MQTT at most once every thirty minutes. B01 traffic does not reset
that streak. Ordinary reconnections use a 10-second, growing backoff and a fresh
client with a new random id in both cases.

With recovery enabled, the measured multi-robot silence can
recreate the account's MQTT client. Upstream's baseline remains active (including
single-robot silence) and uses the same bounded lifecycle. The correlated policy
adds cross-robot evidence; it does not disable or narrow the baseline's counting
rules. Local timeouts and idle time do not trigger reactive recreation.

Cloud sends pause until the broker acknowledges the reply subscription. During
recreation, new cloud requests use the ordinary bounded readiness gate; a request
that cannot become ready within ten seconds (or its shorter caller budget) fails as not sent. The gate is checked
again at publication. Local requests keep operating.
Existing cloud requests get up to 500 ms to finish. Remaining requests, including
B01 map reads, reject with an unknown outcome and are never replayed. Schedule
write reconciliation is independent of this lifecycle.

Recreation is single-flight. Forced client teardown is bounded at two seconds;
the replacement opens immediately using upstream's client factory,
and connection plus subscription readiness is bounded at twenty seconds. Successful
attempts have a one-minute minimum interval; failures back off from one to fifteen
minutes. Both silence policies additionally share upstream's thirty-minute
cooldown, measured from actual teardown. Every replacement resets the baseline
streak, but only silence-triggered recovery starts the thirty-minute cooldown.
Preventive and health-check refreshes use the one-minute minimum interval instead.
A replacement that misses its twenty-second readiness deadline stays alive and
the connector keeps retrying with upstream's backoff and fresh clients. A connected client whose SUBACK remains
missing/refused, or a failed client creation, is retried after the bounded backoff.
Concurrent triggers share one in-flight attempt. Shutdown cancels
waits and prevents another client from being created. Retired client callbacks
cannot change readiness or process messages. Readiness observes actual SUBACK
packets on each fresh client; successful empty subscribe
callbacks leave readiness unchanged. The real mqtt.js loopback-broker regression
runs with recovery both off and on.

## Preventive refresh

Roborock's broker stops delivering replies a little over three hours after a
connection is made (measured at 3 h 10 min to 3 h 18 min) while the link still
looks up. `enableMqttPreventiveRefresh` renews the session before that. It
defaults to true, needs session recovery to be on, and is in the Advanced
troubleshooting section of the plugin config UI. Restart the child bridge after
changing either option or the refresh interval.

`mqttPreventiveRefreshMinutes` sets the session age before preventive refresh,
in whole minutes. The default is **180 minutes (3 hours)**. Any saved positive
whole-minute value takes precedence; a missing or invalid value uses the default.
The value must also fit safely in milliseconds. The settings page retains the
chosen interval when either recovery option is disabled.

When enabled, a once-per-minute check refreshes sessions that have been ready for
at least the configured interval. Refresh can occur up to a minute after that age,
or later while requests are outstanding. Refresh defers if any cloud request is
outstanding, including a write or B01 map request, before closing the send gate.
Commands arriving during that deferral can still use the ready session.
It does not coordinate entire multi-command schedule transactions.

Lifecycle logs contain reasons, generations, timing and cooldowns, not credentials
or request payloads. The regression tests drive real connector callbacks and
request-queue timeouts; upstream baseline tests are retained, with additional tests for overlapping triggers and the shared cooldown.

## Recovery diagnostics

The persisted `MqttSessionDiagnostics` snapshot includes a `recovery` object:
`enabled`, `preventiveRefreshEnabled`, `preventiveRefreshMinutes`,
`inProgress`, `lastReason`, `lastResult`,
`consecutiveFailures`, `cooldownRemainingMs`, and `silenceCooldownRemainingMs`.
The two remaining durations distinguish the general success/failure cooldown from
the shared 30-minute silence cooldown. They are measured when the snapshot is
written; a saved snapshot is not a live countdown.

Results are `never`, `in-progress`, `succeeded`, `failed`, `recovered` (the retained replacement later became ready), `deferred` (new traffic
or an active request made recreation unnecessary), or `stopped` during teardown.
Suppressed attempts do not replace the last actual attempt's reason/result.
Snapshots are emitted when an attempt begins and finishes, including failed
attempts. Diagnostics change neither trigger policy nor retry timing.
With recovery disabled, the object is `{ enabled: false }`; it does
not claim that upstream's separate default cloud-silence rule is disabled.

The ordinary startup watchdog and connection error/closed/recovered logs
also remain active in recovery mode. Client retirement preserves mqtt.js's own
listeners and handshake cleanup; guarded callbacks ignore retired clients.

The diagnostic `lastEligibleRead` records the most recent eligible timeout's
`generation`, `rawSilenceDuringRequest` and `ageMs`, even across disconnect/reconnect.
It is historical evidence only; current-generation correlation is still cleared.
