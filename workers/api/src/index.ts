import { createApp } from "./app";

// Durable Object のクラスは Worker の入口から export する（wrangler.jsonc の durable_objects）。
export { Limiter } from "./objects/limiter";

export { Room } from "./objects/room";

export { Warehouse } from "./objects/warehouse";

const app = createApp();

export default app;
