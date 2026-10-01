import { scheduleGameJob } from "../../apps/server/src/lib/queues";
// Run only with REDIS_URL pointed at an unused loopback port.
const url = new URL(process.env.REDIS_URL ?? "");
if (url.hostname !== "127.0.0.1" || url.port !== "56380") throw new Error("Use the review outage port");
const timer = setTimeout(() => {
  console.log(JSON.stringify({ schedulingStillPendingAfterMs: 2000, catchReached: false }));
  process.exit(0);
}, 2000);
scheduleGameJob("build.complete", "review-outage-probe", 0).then(
  () => { clearTimeout(timer); console.log("Unexpected connection: probe not valid"); process.exit(1); },
  () => { clearTimeout(timer); console.log("Scheduling rejected promptly"); process.exit(1); },
);
