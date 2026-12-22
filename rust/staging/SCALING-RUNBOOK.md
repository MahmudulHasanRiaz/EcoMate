# EcoMate Scaling Runbook — Boss-এর জন্য (ঈদ/spike মুহূর্তে)

## কখন scale করবেন
- CPU বা RAM টানা 70%+ (10 মিনিটের বেশি), অথবা
- p95 latency স্বাভাবিকের 2x, অথবা
- Queue depth বাড়ছে, কমছে না

## Step 1 — Portainer-এ replica বাড়ান (5 মিনিট)
1. Portainer খুলুন → Stacks → EcoMate stack
2. Service `tenant-api` → Scale/Replicas: 1 → 3 → Update
3. Service `worker` → Replicas: 1 → 2 → Update
4. 2-3 মিনিট অপেক্ষা, সব replica healthy কিনা দেখুন (green)
5. CPU/RAM আবার দেখুন — 50%-এর নিচে নামলে থামুন

## Step 2 — তবু চাপ থাকলে limit বাড়ান
1. Service → Resources: CPU limit ও RAM limit বাড়ান (host-এ জায়গা থাকলে)
2. Update → healthy দেখুন

## Step 3 — DB চাপ কিনা বুঝুন
- App CPU কম কিন্তু latency বেশি = DB bottleneck সম্ভাবনা
- তখন replica আর বাড়াবেন না (DB আরও চাপ পাবে)
- আমাকে জানান: PgBouncer/pool/read-replica step আমি করব

## যা করবেন না
- Production-এ load test না
- একসাথে সব service scale না (tenant-api আগে, worker পরে)
- Image বদলাবেন না — একই digest, শুধু replica সংখ্যা

## আগে থেকে ready (Muse-র দায়িত্ব)
- Alert: CPU/RAM 70%, p95, pool saturation, queue depth
- Pool budget: replica বাড়লেও DB connection ceiling (240) পার হবে না
- Load-shed 503: overload-এ system পড়বে না
- Redis cache hot path-এ

## স্থায়ী চাপ হলে (spike না, growth)
- বড় VPS বা আলাদা DB host
- Read replica (analytics/report)
- Realtime (inbox WS) আলাদা replica
- ভারী worker queue আলাদা worker
