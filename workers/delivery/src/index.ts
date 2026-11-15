import { createHandler } from "./handler.ts";
import type { Env } from "./handler.ts";

export default createHandler() satisfies ExportedHandler<Env>;
