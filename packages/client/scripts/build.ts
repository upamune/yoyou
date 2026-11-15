/**
 * `bun run --cwd packages/client build`: 同梱クライアントを束ねて、配信 Worker の
 * client-script.generated.ts を書き直す（コミットする生成物。理由は bundle.ts）。
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { bundleClient, GENERATED_FILE, renderGenerated } from "./bundle";

await writeFile(GENERATED_FILE, renderGenerated(await bundleClient()));

console.log(`wrote ${path.relative(process.cwd(), GENERATED_FILE)}`);
