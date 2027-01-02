# Operator-controlled lookup concurrency

Lookup rate and concurrent work are separate settings. The small deployment used 120 global / 60 per-actor lookups per minute, three application work slots, three Law slots and two Taxlaw slots. The previous six-call observation did not measure saturation; it only showed low resource use during ordinary reads.

## Configuration

`TAXLAB_LOOKUP_RPM=0` and `TAXLAB_LOOKUP_RPM_PER_ACTOR=0` explicitly disable the two lookup token buckets. Zero is reported as zero in `/health`. A positive value restores the corresponding bucket, and either bucket can be disabled independently. Blank, negative and malformed settings are rejected.

`TAXLAB_MAX_ACTIVE`, `KOREAN_LAW_MCP_MAX_CONCURRENT_CALLS` and `TAXLAW_MCP_MAX_CONCURRENT_CALLS` control application and provider concurrency. All accept positive integers. Default values remain 3, 3 and 2 unless configured. Transport settings (`TAXLAB_MAX_TRANSPORTS`, `TAXLAB_MAX_TRANSPORTS_PER_ACTOR`) also need enough room for a stateless parallel test.

Taxlaw has another client-side HTTP bucket per source host. `TAXLAW_RATE_PER_MIN` and `TAXLAW_RATE_BURST` now pass explicitly validated values to the child; defaults remain 60 and 5. The pinned provider interprets zero as deny-all, so these settings require positive values. An experiment can use a sufficiently high finite rate and burst, and must report those values instead of describing this child bucket as disabled. Origin-server responses, including 429/403, remain observable and must not be bypassed or blindly retried.

Request/authentication RPM, memory pressure, response size and time limits are independent of lookup RPM. Increasing VM RAM alone does not change explicitly configured concurrency or the default small profile.

`TAXLAW_HTTP_TIMEOUT_MS` sets the provider's HTTP phase timeout (100..55000 ms, default 12000). `TAXLAW_HTTP_RETRIES` accepts `0` or `1` (default 1). These explicitly forwarded settings apply to NTS and OLTA; the separate `TAXLAW_MCP_TIMEOUT_MS` remains the whole-call deadline, including startup and all HTTP work. A 45000 ms / zero-retry experiment permits a longer single attempt without retry traffic, while the default 60000 ms MCP and 75000 ms response deadlines still apply. HTTP phase limits do not replace the total deadline and cannot establish successful capacity on their own.

`TAXLAW_HTTP_MAX_CONNECTIONS` controls active HTTP connections in both Taxlaw source clients (default 10). Explicit `0` maps to HTTPX's `None`, removing this pool cap. `TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS` separately bounds retained idle connections (positive integer, default 5). The harness adapter supplies these limits through the two provider modules' client factories, preserving their original timeout, headers, redirect policy and close/reconnect lifecycle. The global HTTPX module and installed provider files are unchanged. Offline integration tests exercise real loopback HTTP concurrency for both factories so provider updates cannot silently restore the ten-connection cap.

## Experiment evidence

Use the deployed reviewed source and record the effective configuration, release commit and provider pins. Run the load generator outside the small VM so its CPU and memory do not distort the service measurement. Observe the service cgroup and host CPU, memory, swap, disk pressure, active work and queued work together.

Measure warmed repeated reads separately from distinct real-source reads. Advance through bounded concurrency levels (5, 10, 20, 50, 100) only while the preceding stage completes and the server remains responsive. Record all failures, p50/p95 latency, throughput and peak resource use. Do not interpret cached throughput as uncached source capacity, or short bursts as sustained capacity. A provider block, memory pressure, unresolved timeout or health failure ends escalation; it is a test result, not a reason to increase retries.

Keep the previous operator configuration for rollback. The final selected values and live verification belong in the experiment report; adding these configuration options alone does not establish a new supported capacity.
