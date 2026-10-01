import { env } from "../../apps/server/src/lib/env";
console.log(JSON.stringify({ acceptedProductionExampleSecrets: env.NODE_ENV === "production" }));
