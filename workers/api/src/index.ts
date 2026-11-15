import { createApp } from "./app.ts";

// Durable Object のクラスは Worker の入口から export する（wrangler.jsonc の durable_objects）。
export { Limiter } from "./objects/limiter.ts";

export { Room } from "./objects/room.ts";

export { Warehouse } from "./objects/warehouse.ts";

const app = createApp();

export default app;
