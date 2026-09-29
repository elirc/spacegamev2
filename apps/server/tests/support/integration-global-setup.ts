import { createConnection } from "node:net";
import { configureIsolatedTestEnvironment } from "../../scripts/test-isolation";

/** Fail before test imports open Redis connections with unlimited retries. */
export default async function setup() {
  const isolated = configureIsolatedTestEnvironment();
  await Promise.all([
    reachable(isolated.databaseUrl, 5432, "isolated PostgreSQL"),
    reachable(isolated.redisUrl, 6379, "isolated Redis"),
  ]);
}

function reachable(value: string, defaultPort: number, label: string) {
  const url = new URL(value);
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port || defaultPort) });
    const fail = () => {
      socket.destroy();
      reject(new Error(`${label} is unavailable; required integration tests cannot run`));
    };
    socket.setTimeout(3000, fail);
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}
