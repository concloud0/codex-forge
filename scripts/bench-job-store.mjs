import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { addJobEvent, createJobStore, MAX_EVENTS_PER_JOB, sanitizeJob, saveJson, withFileLock } from "../src/job-store.mjs";

function seedJob(index, payload) {
  const job = sanitizeJob({ jobId: "job_" + index, status: "running", lastResponse: "x".repeat(8_000) });
  for (let i = 0; i < 20; i++) addJobEvent(job, "cmd", "[exit=0, 20 ms] $ echo " + i);
  if (payload === "legacy") {
    while (job.events.length < MAX_EVENTS_PER_JOB) {
      addJobEvent(job, job.events.length % 2 ? "delta" : "think", "x".repeat(500));
    }
  } else {
    job.livePreview = { type: "delta", text: "x".repeat(1200), ts: job.updatedAt };
  }
  return job;
}

function writer({ dataDir, index }) {
  const instanceId = `inst_${process.pid}_${index}`;
  const store = createJobStore({ dataDir, instanceId });
  parentPort.on("message", () => {
    const start = performance.now();
    // Time acquisition separately from loading/sanitizing and the atomic, fsynced save.
    const sample = withFileLock(store.JOBS_LOCK, instanceId, () => {
      const lockWaitMs = performance.now() - start;
      const jobs = store.loadJobsStrict();
      jobs[index].updatedAt = new Date().toISOString();
      const writing = performance.now();
      saveJson(store.JOBS_FILE, jobs, instanceId, { compact: true, fsync: true });
      const writeMs = performance.now() - writing;
      return { lockWaitMs, writeMs, bytes: fs.statSync(store.JOBS_FILE).size };
    });
    parentPort.postMessage(sample);
  });
  parentPort.postMessage("ready");
}

function p95(samples, key) {
  const sorted = samples.map((sample) => sample[key]).sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(3));
}

async function benchmark(workers, store, payload, rounds) {
  const writers = workers.length;
  const jobs = workers.map((_, i) => seedJob(i, payload));
  saveJson(store.JOBS_FILE, jobs, "seed", { compact: true, fsync: true });
  const samples = [];
  const start = performance.now();
  // Start each round together so that a fast writer cannot monopolize the lock.
  for (let i = 0; i < rounds; i++) {
    const batch = await Promise.all(workers.map(async (worker) => {
      const reply = once(worker, "message");
      worker.postMessage(i);
      const [sample] = await reply;
      return sample;
    }));
    samples.push(...batch);
  }
  const elapsed = performance.now() - start;
  const bytes = samples.reduce((sum, sample) => sum + sample.bytes, 0);
  return {
    writers, payload, writes: samples.length,
    lockWaitP95Ms: p95(samples, "lockWaitMs"), writeP95Ms: p95(samples, "writeMs"),
    avgFileBytes: Math.round(bytes / samples.length), writtenBytesPerMin: Math.round(bytes * 60_000 / elapsed),
  };
}

async function main() {
  const rounds = process.argv.includes("--quick") ? 4 : 40;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-job-store-"));
  const workers = [];
  try {
    const store = createJobStore({ dataDir, instanceId: "seed" });
    const results = [];
    for (const writers of [1, 4, 8]) {
      const ready = [];
      while (workers.length < writers) {
        const worker = new Worker(new URL(import.meta.url), { workerData: { dataDir, index: workers.length } });
        workers.push(worker);
        ready.push(once(worker, "message"));
      }
      await Promise.all(ready);
      for (const payload of ["legacy", "slim"]) {
        results.push(await benchmark(workers, store, payload, rounds));
      }
    }
    console.log(JSON.stringify({ rounds, results }));
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isMainThread) await main();
else writer(workerData);
