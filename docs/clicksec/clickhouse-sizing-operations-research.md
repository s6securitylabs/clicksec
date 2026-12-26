# ClickSec: ClickHouse research and recommendations

## Recommendation
Keep the default ClickSec deployment single-node and straightforward. Establish a measured capacity envelope, monitoring and tested recovery before adding clustering. Offer a separate HA profile; introduce sharding only when evidence shows one shard cannot meet the workload. These are proposed engineering directions, not verified ClickSec capacity or an instruction to change production.

## 1. Hardware and sizing

ClickHouse sizing depends on query concurrency, ingestion throughput, retained volume, query complexity and operating cost. Its general-purpose guidance uses approximately 4 GB RAM per CPU core; analytical guidance uses 8 GB/core. SSD storage is preferred. The usage guide recommends 32 GB RAM or more and warns that defaults may cause memory exceptions below 16 GB. The sizing page separately gives an 8 GB lower bound for its low-volume guidance. These are different guidance levels, not a demonstrated ClickSec minimum. [1][2]

Proposed starting profiles for benchmarking, allocating these resources to ClickHouse itself:
- Development/smoke tests: 4 vCPU and 8–16 GB RAM, SSD. Reduced concurrency and memory-aware settings required; not a production performance claim.
- Initial production reference: 8 vCPU and 32 GB RAM, SSD/NVMe with stable latency.
- Higher-concurrency/retention candidate: 16 vCPU and 64 GB RAM, or more memory if profiling shows query/cache pressure.
- Reserve additional resources for ClickSec API/UI, collectors, MongoDB, OS/page cache and operational overhead. A VM containing all services needs more than the ClickHouse allocation above.

Do not publish supported events/second or retention capacity until measured with representative ClickSec events, schema and concurrent searches/alerts. Benchmark sustained ingestion plus bursts, representative searches and alert evaluation, background merges, and retention expiry together. Record ingest-to-query delay, p95/p99 query latency, errors, CPU, memory and disk latency.

Capacity planning recommendation: measure compressed bytes/day from actual stored table data over a representative period. Plan per replica from compressed bytes/day × retention days, then add materialized views/indexes, system logs, growth and temporary merge/mutation space. Provision to keep steady-state disks at most about 70–75% full as an initial operational target, then validate peak free-space needs. Replicas multiply total physical storage; raw event size is not stored size. This target is our proposed headroom policy, not a ClickHouse guarantee.

## 2. Deployment defaults

The OSS guide favours SSDs, ext4 or XFS, modern kernels, THP set to madvise, and Keeper over ZooKeeper. Keeper is sensitive to disk latency; production placement should isolate its storage/resources from ClickHouse contention. [2]

For ClickSec:
- Use durable, low-latency SSD/NVMe storage. Avoid placing ClickHouse or Keeper on a host with known storage stalls.
- Keep memory, query execution time, query concurrency, collector queues/retries and container logs bounded. Align ClickHouse settings with the actual container/cgroup limits; leave room for background work and page cache.
- Use version-pinned, tested images and config.d/users.d overrides rather than editing vendor defaults. The cluster tutorial explicitly recommends these override directories. [4]
- Add a read-only installation preflight for resources, disk space, CPU compatibility and relevant host settings. Host-wide governor, THP and filesystem changes require operator review; a container installer must not silently tune the hypervisor.
- Do not copy all OSS tips literally: the page mixes contemporary advice with legacy scheduler, RAID and ZooKeeper examples. Validate against the deployed kernel, device and ClickHouse version. Do not remove encryption or change storage layout simply because a generic performance guide prefers another approach.

## 3. Monitoring and readiness

ClickHouse supplies an authenticated /dashboard, system.metrics, system.events, system.asynchronous_metrics and Prometheus export. /ping establishes server availability only. For replicas, /replicas_status can reject delayed replicas based on max_replica_delay_for_distributed_queries. [3]

Recommended ClickSec health layers:
- Liveness: /ping.
- Application readiness: authenticated bounded SELECT against the expected database/table, plus schema/migration compatibility checks. A successful ping is not proof ingestion/search works.
- End-to-end health: scheduled low-volume synthetic ingestion and query verification with a freshness target; keep test data identifiable and bounded.
- Capacity: memory pressure/OOMs, CPU contention, disk latency/free space and growth, ingestion freshness, query latency/errors, active parts and merge backlog.
- HA additions: replication delay/queue age, read-only or expired replicas, Keeper quorum/latency and distributed delivery backlog. Check exact metrics against the installed version.
- Export externally so a failed ClickHouse server cannot erase visibility into its own outage. Protect dashboard/metrics access; bound system-log retention and label cardinality.

Alert on sustained user-impacting symptoms or growing backlogs, not every CPU spike. Deduplicate and notify once on failure and recovery. Do not apply the low-memory guide's advice to disable observability logs as the ordinary production default; decide the memory/visibility trade-off explicitly. [2][3]

## 4. Replication and scaling

The example uses two shards, two replicas per shard, and three Keeper nodes. ReplicatedMergeTree stores replicated local data; Distributed routes across shards; ON CLUSTER distributes DDL, not row inserts. internal_replication=true directs distributed writes to one replica for the replicated engine to replicate. The example doubles physical data storage relative to unreplicated shards. [4]

Proposed staged topology:
1. Default: one ClickHouse node, monitored with off-host backups and a tested restore. Document this as non-HA.
2. HA option: one shard with replicas on independent failure domains and three Keeper voters. Two data replicas are a cost-conscious option to test, not a blanket vendor recommendation: the sizing guide generally recommends at least three replicas per shard, or two with Amazon EBS. Choose the replication factor from the required failure tolerance and durability model. [1][4]
3. Scale-out option: two shards with replicas only after measured CPU, storage or query limits justify it. ClickHouse does not automatically shard or rebalance existing data; resharding is significant work. [1]

Do not treat the single-host Docker tutorial as production HA. Separate containers on one physical host still share a failure domain. Keeper coordinates replication; it is not another data replica. Replication is not backup, and acknowledgement/durability, replica freshness, client failover, retries and partial-shard failure must be explicitly designed and tested. Do not claim zero data loss from replica count alone.

Before endorsing clustered ClickSec support, audit and test all schema migrations, materialized views, retention operations, ingestion destinations and read paths for replicated/local/distributed table semantics. Choose a shard key from actual tenant and query patterns; do not blindly copy the example's rand(). Test loss of a data node, Keeper voter and network connectivity, replica catch-up, rolling upgrades and restore. MongoDB and the remaining application services also require their own availability/recovery design; ClickHouse HA alone is not ClickSec HA.

## Priorities
- P0: establish a reproducible single-node baseline; measure real stored volume and end-to-end performance; add readiness/monitoring and verify backup/restore.
- P1: publish benchmark-backed deployment tiers, a sizing worksheet, retention/headroom policy and operator preflight.
- P2: separately qualify an optional single-shard HA deployment.
- P3: qualify sharding only when workload measurements justify the complexity.

## Sources

[1] https://clickhouse.com/docs/guides/oss/best-practices/sizing-and-hardware-recommendations
[2] https://clickhouse.com/docs/guides/oss/best-practices/tips
[3] https://clickhouse.com/docs/guides/oss/deployment-and-scaling/monitoring/monitoring
[4] https://clickhouse.com/docs/guides/oss/deployment-and-scaling/examples/2-shards-2-replicas
