//! Scheduler leader runtime (wave 7): the 44 Node `setInterval`
//! sites become named interval schedulers that must hold a Redis
//! leader lock before each tick (queues/leader.rs design) — only
//! the holder runs, so multi-replica ticks never double-fire.
//! Plus BullMQ Job Scheduler (repeatable) registration parity for
//! the schedulers Node already owns in Redis: storage-gauge cron,
//! media recover, backup lifecycle-recovery. Registration is
//! idempotent upsert by scheduler id, same ids/data/opts as Node,
//! so Rust registering over Node's is a no-op — cutover-safe.
//!
//! NOT registered here: `backup-schedule-{sha256(cron\0scope)}`
//! (dynamic per configured cron, owned by backup settings flow)
//! and marketing sync interval (env-driven period, module-owned).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bullmq::Queue;
use bullmq::job_scheduler::RepeatOptions;
use bullmq::options::{JobOptions, QueueOptions, RedisConnectionOptions};
use bullmq::types::RemoveOnFinish;
use serde_json::{Value, json};

use crate::queues::{LeaderLock, LockDecision, lock_key};

const RENEW_LUA: &str = "if redis.call('GET', KEYS[1]) == ARGV[1] then \
    return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_LUA: &str = "if redis.call('GET', KEYS[1]) == ARGV[1] then \
    return redis.call('DEL', KEYS[1]) else return 0 end";

fn process_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(
        "{}-{}-{}",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::SeqCst)
    )
}

/// Redis leader lock client (single Redis, no Redlock quorum —
/// same trust domain as BullMQ; fail-closed on Redis error).
#[derive(Clone)]
pub struct LeaderClient {
    client: redis::Client,
    token: String,
}

impl LeaderClient {
    pub fn new(redis_url: &str) -> Result<Self, String> {
        let client = redis::Client::open(redis_url).map_err(|e| format!("redis client: {e}"))?;
        Ok(Self {
            client,
            token: process_token(),
        })
    }

    async fn conn(&self) -> Result<redis::aio::ConnectionManager, String> {
        redis::aio::ConnectionManager::new(self.client.clone())
            .await
            .map_err(|e| format!("redis connect: {e}"))
    }

    /// `SET key token NX PX ttl` — Run only if we acquired.
    pub async fn try_acquire(&self, scheduler: &str, lock: LeaderLock) -> LockDecision {
        let result = async {
            let mut conn = self.conn().await?;
            let reply: Option<String> = redis::cmd("SET")
                .arg(lock_key(scheduler))
                .arg(&self.token)
                .arg("NX")
                .arg("PX")
                .arg(lock.ttl().as_millis() as u64)
                .query_async(&mut conn)
                .await
                .map_err(|e| e.to_string())?;
            Ok::<bool, String>(reply.is_some())
        }
        .await;
        match result {
            Ok(acquired) => LockDecision::from_acquire(Ok(acquired)),
            Err(e) => {
                tracing::warn!(scheduler, error = %e, "leader lock acquire failed; skipping tick");
                LockDecision::from_acquire(Err(()))
            }
        }
    }

    /// Compare-and-expire renew; false = lock lost to another holder.
    pub async fn renew(&self, scheduler: &str, lock: LeaderLock) -> bool {
        let result = async {
            let mut conn = self.conn().await?;
            let reply: i64 = redis::Script::new(RENEW_LUA)
                .key(lock_key(scheduler))
                .arg(&self.token)
                .arg(lock.ttl().as_millis() as u64)
                .invoke_async(&mut conn)
                .await
                .map_err(|e| e.to_string())?;
            Ok::<bool, String>(reply == 1)
        }
        .await;
        result.unwrap_or(false)
    }

    /// Compare-and-del release; never deletes another holder's lock.
    pub async fn release(&self, scheduler: &str) {
        let result = async {
            let mut conn = self.conn().await?;
            let _: i64 = redis::Script::new(RELEASE_LUA)
                .key(lock_key(scheduler))
                .arg(&self.token)
                .invoke_async(&mut conn)
                .await
                .map_err(|e| e.to_string())?;
            Ok::<(), String>(())
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(scheduler, error = %e, "leader lock release failed; TTL will free it");
        }
    }
}

/// One interval scheduler: name + tick + work. Work runs only on
/// the lock holder; a tick that overruns its interval renews the
/// lock in the background and the next tick is skipped, never
/// overlapped (Node sweeps guard the same way).
pub struct IntervalScheduler {
    pub name: &'static str,
    pub tick: Duration,
    pub work: Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>,
}

/// Running scheduler set; `shutdown` stops future ticks.
pub struct SchedulerRuntime {
    stop: Arc<AtomicBool>,
    handles: Vec<tokio::task::JoinHandle<()>>,
    names: Vec<&'static str>,
}

impl SchedulerRuntime {
    pub fn start(leader: LeaderClient, schedulers: Vec<IntervalScheduler>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let mut handles = Vec::new();
        let mut names = Vec::new();
        for scheduler in schedulers {
            names.push(scheduler.name);
            let leader = leader.clone();
            let stop = Arc::clone(&stop);
            handles.push(tokio::spawn(async move {
                let lock = LeaderLock::new(scheduler.tick);
                let mut interval = tokio::time::interval(scheduler.tick);
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                interval.tick().await; // first tick after one interval, like setInterval
                while !stop.load(Ordering::SeqCst) {
                    interval.tick().await;
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    if leader.try_acquire(scheduler.name, lock).await != LockDecision::Run {
                        continue;
                    }
                    // Renew while work runs so a long tick keeps leadership.
                    let renew_leader = leader.clone();
                    let renew_stop = Arc::new(AtomicBool::new(false));
                    let renew_flag = Arc::clone(&renew_stop);
                    let renewer = tokio::spawn(async move {
                        let mut every = tokio::time::interval(lock.tick / 2);
                        every.tick().await;
                        while !renew_flag.load(Ordering::SeqCst) {
                            every.tick().await;
                            if renew_flag.load(Ordering::SeqCst) {
                                break;
                            }
                            if !renew_leader.renew(scheduler.name, lock).await {
                                tracing::warn!(
                                    scheduler = scheduler.name,
                                    "leader lock lost mid-tick"
                                );
                                break;
                            }
                        }
                    });
                    (scheduler.work)().await;
                    renew_stop.store(true, Ordering::SeqCst);
                    renewer.abort();
                    leader.release(scheduler.name).await;
                }
            }));
        }
        Self {
            stop,
            handles,
            names,
        }
    }

    pub fn names(&self) -> &[&'static str] {
        &self.names
    }

    pub async fn shutdown(self) {
        self.stop.store(true, Ordering::SeqCst);
        for handle in self.handles {
            handle.abort();
        }
    }
}

/// One BullMQ Job Scheduler registration, Node-identical.
#[derive(Debug, Clone, PartialEq)]
pub struct RepeatableSpec {
    pub queue: &'static str,
    pub scheduler_id: &'static str,
    pub job_name: &'static str,
    pub pattern: Option<&'static str>,
    pub tz: Option<&'static str>,
    pub every_ms: Option<u64>,
    pub data: Value,
    pub attempts: Option<u32>,
    pub remove_on_complete: Option<u32>,
    pub remove_on_fail: Option<u32>,
}

/// Repeatables Node registers today (evidence in module docs).
pub fn node_repeatables() -> Vec<RepeatableSpec> {
    vec![
        // storage-gauge.scheduler.ts: 00:05 Asia/Dhaka daily.
        RepeatableSpec {
            queue: "metering",
            scheduler_id: "storage-gauge",
            job_name: "storage-gauge",
            pattern: Some("5 0 * * *"),
            tz: Some("Asia/Dhaka"),
            every_ms: None,
            data: json!({ "fanOut": true }),
            attempts: None,
            remove_on_complete: Some(20),
            remove_on_fail: Some(1000),
        },
        // media-queue.service.ts: recover sweep every 5 minutes.
        RepeatableSpec {
            queue: "media",
            scheduler_id: "recover",
            job_name: "recover",
            pattern: None,
            tz: None,
            every_ms: Some(300_000),
            data: json!({}),
            attempts: Some(1),
            remove_on_complete: None,
            remove_on_fail: None,
        },
        // Stuck-QUEUED inbox heal every 60s (Boss round-6).
        RepeatableSpec {
            queue: "inbox-send",
            scheduler_id: "inbox-stuck-sweep",
            job_name: "stuck-sweep",
            pattern: None,
            tz: None,
            every_ms: Some(60_000),
            data: json!({}),
            attempts: Some(1),
            remove_on_complete: Some(20),
            remove_on_fail: Some(100),
        },
        // backup.service.ts: lifecycle recovery every 60s.
        RepeatableSpec {
            queue: "backup",
            scheduler_id: "backup-lifecycle-recovery",
            job_name: "lifecycle-recovery",
            pattern: None,
            tz: None,
            every_ms: Some(60_000),
            data: json!({ "operation": "reconcile" }),
            attempts: None,
            remove_on_complete: None,
            remove_on_fail: None,
        },
    ]
}

/// Upsert every spec (idempotent; same ids Node uses).
pub async fn register_repeatables(
    redis_url: &str,
    specs: &[RepeatableSpec],
) -> Result<Vec<&'static str>, String> {
    let mut registered = Vec::new();
    for spec in specs {
        let queue = Queue::with_options(
            spec.queue,
            QueueOptions {
                connection: RedisConnectionOptions {
                    url: redis_url.to_string(),
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .await
        .map_err(|e| format!("bullmq queue {} connect failed: {e}", spec.queue))?;
        let repeat = RepeatOptions {
            pattern: spec.pattern.map(str::to_string),
            every: spec.every_ms,
            tz: spec.tz.map(str::to_string),
            ..Default::default()
        };
        let opts = JobOptions {
            attempts: spec.attempts,
            remove_on_complete: spec
                .remove_on_complete
                .map(|n| RemoveOnFinish::Count(n as usize)),
            remove_on_fail: spec
                .remove_on_fail
                .map(|n| RemoveOnFinish::Count(n as usize)),
            ..Default::default()
        };
        queue
            .upsert_job_scheduler(
                spec.scheduler_id,
                repeat,
                Some(spec.job_name),
                Some(spec.data.clone()),
                Some(opts),
            )
            .await
            .map_err(|e| format!("upsert scheduler {} failed: {e}", spec.scheduler_id))?;
        tracing::info!(
            queue = spec.queue,
            scheduler = spec.scheduler_id,
            "repeatable registered"
        );
        registered.push(spec.scheduler_id);
    }
    Ok(registered)
}
