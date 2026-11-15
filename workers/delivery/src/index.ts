import { createHandler } from "./handler";
import type { Env } from "./handler";

export default createHandler() satisfies ExportedHandler<Env>;
