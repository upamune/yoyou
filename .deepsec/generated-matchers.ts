import { compileDeclarativeMatchers, type DeepsecPlugin } from "deepsec/config";

const specs = [
  {
    "version": 1,
    "slug": "cloudflare-room-websocket-contract",
    "description": "Detects the Hono room route, connection boundary, serialized attachment contract, and Cloudflare Durable Object WebSocket handlers that constitute the platform WebSocket surface.",
    "noiseTier": "precise",
    "filePatterns": [
      "workers/api/src/platform/routes.ts",
      "workers/api/src/platform/realtime.ts",
      "workers/api/src/platform/room-protocol.ts",
      "workers/api/src/objects/room.ts"
    ],
    "patterns": [
      {
        "source": "app\\.get\\(\\s*\"/rooms/:room\"",
        "label": "Hono WebSocket room route"
      },
      {
        "source": "^export const connectRoom = \\(",
        "flags": "m",
        "label": "WebSocket-to-Durable-Object connection boundary"
      },
      {
        "source": "^export const Attachment = Schema\\.Struct\\(\\{",
        "flags": "m",
        "label": "Serialized WebSocket attachment contract"
      },
      {
        "source": "^\\s*this\\.ctx\\.acceptWebSocket\\(server\\);\\s*$",
        "flags": "m",
        "label": "Cloudflare hibernating WebSocket registration"
      },
      {
        "source": "^\\s*override webSocketMessage\\(",
        "flags": "m",
        "label": "Durable Object WebSocket message handler"
      }
    ],
    "examples": [
      "app.get(\n    \"/rooms/:room\"",
      "export const connectRoom = (",
      "export const Attachment = Schema.Struct({",
      "    this.ctx.acceptWebSocket(server);",
      "  override webSocketMessage("
    ],
    "closesSurfaceIds": [
      "platform-websocket"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-cli-operation-boundary",
    "description": "Detects the yoyou package CLI entrypoint and the exact exported configuration, deployment, bundling, and initialization operations dispatched by it.",
    "noiseTier": "precise",
    "filePatterns": [
      "packages/cli/src/cli.ts",
      "packages/cli/src/config.ts",
      "packages/cli/src/bundle.ts",
      "packages/cli/src/deploy.ts",
      "packages/cli/src/init.ts"
    ],
    "patterns": [
      {
        "source": "^if \\(import\\.meta\\.main\\) \\{",
        "flags": "m",
        "label": "Node CLI executable entrypoint"
      },
      {
        "source": "^export const loadConfig = \\(",
        "flags": "m",
        "label": "CLI credential and endpoint configuration boundary"
      },
      {
        "source": "^export const collectDirectory = \\(",
        "flags": "m",
        "label": "CLI deployment directory collection boundary"
      },
      {
        "source": "^export const deployBundle = \\(",
        "flags": "m",
        "label": "CLI deployment operation"
      },
      {
        "source": "^export const initProject = \\(",
        "flags": "m",
        "label": "CLI project initialization operation"
      }
    ],
    "examples": [
      "if (import.meta.main) {",
      "export const loadConfig = (",
      "export const collectDirectory = (",
      "export const deployBundle = (",
      "export const initProject = ("
    ],
    "closesSurfaceIds": [
      "yoyou-cli"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-mcp-deploy-registration",
    "description": "Detects yoyou's registered MCP deploy tool, stdio server registration, and the exact configuration and bundle-input boundaries consumed by that tool.",
    "noiseTier": "precise",
    "filePatterns": [
      "packages/cli/src/mcp.ts",
      "packages/cli/src/config.ts",
      "packages/cli/src/bundle.ts"
    ],
    "patterns": [
      {
        "source": "^const Deploy = Tool\\.make\\(\"deploy\", \\{",
        "flags": "m",
        "label": "Registered MCP deploy tool"
      },
      {
        "source": "^export const registrations = \\(deps: ToolDeps\\) =>$",
        "flags": "m",
        "label": "MCP toolkit-handler registration boundary"
      },
      {
        "source": "^\\s*McpServer\\.layerStdio\\(\\{",
        "flags": "m",
        "label": "MCP stdio transport registration"
      },
      {
        "source": "^export const collect(?:Directory|Inline) = \\(",
        "flags": "m",
        "label": "MCP deploy input provider"
      },
      {
        "source": "^export const loadConfig = \\(",
        "flags": "m",
        "label": "MCP API credential provider"
      }
    ],
    "examples": [
      "const Deploy = Tool.make(\"deploy\", {",
      "export const registrations = (deps: ToolDeps) =>",
      "    McpServer.layerStdio({",
      "export const collectInline = (",
      "export const loadConfig = ("
    ],
    "closesSurfaceIds": [
      "yoyou-mcp-tools"
    ]
  },
  {
    "version": 1,
    "slug": "cloudflare-do-rpc-binding",
    "description": "Detects exported Cloudflare Durable Object implementations and named-namespace stub acquisition used for internal RPC calls.",
    "noiseTier": "precise",
    "filePatterns": [
      "workers/api/src/objects/room.ts",
      "workers/api/src/objects/warehouse.ts",
      "workers/api/src/objects/limiter.ts",
      "workers/api/src/platform/realtime.ts",
      "workers/api/src/platform/warehouse.ts",
      "workers/api/src/platform/rate-limit.ts"
    ],
    "patterns": [
      {
        "source": "^export class [A-Za-z_$][A-Za-z0-9_$]* extends DurableObject \\{",
        "flags": "m",
        "label": "Cloudflare Durable Object RPC implementation"
      },
      {
        "source": "\\.get\\(namespace\\.idFromName\\(",
        "label": "Named Durable Object RPC stub acquisition"
      }
    ],
    "examples": [
      "export class Limiter extends DurableObject {",
      ".get(namespace.idFromName(`limit:${site}`))"
    ],
    "closesSurfaceIds": [
      "durable-object-rpc"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-operator-config-runner",
    "description": "Detects the repository's concrete operator CLI entrypoints and exported Wrangler configuration-generation boundaries.",
    "noiseTier": "precise",
    "filePatterns": [
      "workers/api/scripts/bootstrap-token.ts",
      "workers/api/scripts/configure.ts",
      "workers/api/scripts/local-config.ts"
    ],
    "patterns": [
      {
        "source": "^const \\{ values \\} = parseArgs\\(\\{",
        "flags": "m",
        "label": "Bootstrap-token CLI argument registration"
      },
      {
        "source": "^const program = Effect\\.gen\\(function\\* configure\\(\\) \\{",
        "flags": "m",
        "label": "Wrangler configuration CLI program"
      },
      {
        "source": "^export const parseSetupEnv = \\(",
        "flags": "m",
        "label": "Operator setup-input boundary"
      },
      {
        "source": "^export const buildLocalConfigs = \\(",
        "flags": "m",
        "label": "Worker configuration generation boundary"
      }
    ],
    "examples": [
      "const { values } = parseArgs({",
      "const program = Effect.gen(function* configure() {",
      "export const parseSetupEnv = (",
      "export const buildLocalConfigs = ("
    ],
    "closesSurfaceIds": [
      "operator-setup-cli"
    ]
  },
  {
    "version": 1,
    "slug": "cloudflare-static-assets-public-site",
    "description": "Detects the landing site's concrete Cloudflare Workers Static Assets binding together with its public workers.dev exposure.",
    "noiseTier": "precise",
    "filePatterns": [
      "apps/landing/wrangler.jsonc"
    ],
    "patterns": [
      {
        "source": "\"assets\"\\s*:\\s*\\{\\s*\"directory\"\\s*:\\s*\"\\./public\"\\s*,?\\s*\\}[\\s\\S]*?\"workers_dev\"\\s*:\\s*true",
        "label": "Public Cloudflare Workers Static Assets site"
      }
    ],
    "examples": [
      "\"assets\": {\n    \"directory\": \"./public\",\n  },\n  \"workers_dev\": true"
    ],
    "closesSurfaceIds": [
      "landing-static-site"
    ]
  },
  {
    "version": 1,
    "slug": "cloudflare-workers-dev-static-assets",
    "description": "Detects Cloudflare Wrangler configurations that publicly serve a static directory through Workers Static Assets on workers.dev.",
    "noiseTier": "precise",
    "filePatterns": [
      "**/wrangler.json",
      "**/wrangler.jsonc"
    ],
    "patterns": [
      {
        "source": "^\\s*\"assets\"\\s*:\\s*\\{[\\s\\S]*?^\\s*\"directory\"\\s*:\\s*\"[^\"]+\"\\s*,?\\s*$[\\s\\S]*?^\\s*\\}\\s*,?\\s*$[\\s\\S]*?^\\s*\"workers_dev\"\\s*:\\s*true\\s*,?\\s*$",
        "flags": "m",
        "label": "Workers Static Assets directory exposed through workers.dev"
      }
    ],
    "examples": [
      "\"assets\": {\n  \"directory\": \"./public\",\n},\n\"compatibility_date\": \"2026-11-01\",\n\"name\": \"yoyou-landing\",\n\"workers_dev\": true,"
    ],
    "closesSurfaceIds": [
      "landing-static-site"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-landing-static-assets",
    "description": "Detects the public yoyou landing site registered through Cloudflare Wrangler Static Assets with workers.dev exposure.",
    "noiseTier": "precise",
    "filePatterns": [
      "apps/landing/wrangler.jsonc"
    ],
    "patterns": [
      {
        "source": "^\\s*\"assets\"\\s*:\\s*\\{\\s*\"directory\"\\s*:\\s*\"\\./public\"\\s*,?\\s*\\}\\s*,?[\\s\\S]*?^\\s*\"workers_dev\"\\s*:\\s*true\\s*,?\\s*$",
        "flags": "m",
        "label": "Cloudflare public static-assets landing-site registration"
      }
    ],
    "examples": [
      "  \"assets\": {\n    \"directory\": \"./public\",\n  },\n  \"compatibility_date\": \"2026-11-01\",\n  \"name\": \"yoyou-landing\",\n  \"workers_dev\": true,"
    ],
    "closesSurfaceIds": [
      "landing-static-site"
    ]
  },
  {
    "version": 1,
    "slug": "wrangler-public-static-directory",
    "description": "Detects the landing site's Wrangler Static Assets directory registration when publicly exposed through workers.dev.",
    "noiseTier": "precise",
    "filePatterns": [
      "apps/landing/wrangler.jsonc"
    ],
    "patterns": [
      {
        "source": "^\\s*\"assets\"\\s*:\\s*\\{\\s*\"directory\"\\s*:\\s*\"\\./public\"\\s*,?\\s*\\},?[\\s\\S]*?^\\s*\"workers_dev\"\\s*:\\s*true\\s*,?\\s*$",
        "flags": "m",
        "label": "Public Wrangler Static Assets directory"
      }
    ],
    "examples": [
      "\"assets\": {\n  \"directory\": \"./public\",\n},\n\"compatibility_date\": \"2026-11-01\",\n\"name\": \"yoyou-landing\",\n\"workers_dev\": true,"
    ],
    "closesSurfaceIds": [
      "landing-static-site"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-management-worker-registration",
    "description": "Detects the yoyou management Worker's Hono application registration, default Worker export, and Access-JWT session exchange boundary.",
    "noiseTier": "precise",
    "filePatterns": [
      "workers/api/src/index.ts",
      "workers/api/src/app.ts",
      "workers/api/src/session.ts"
    ],
    "patterns": [
      {
        "source": "^export default app;$",
        "flags": "m",
        "label": "Management Worker default export"
      },
      {
        "source": "^export const createApp = \\(options: AppOptions = \\{\\}\\) => \\{$",
        "flags": "m",
        "label": "Management Hono app factory"
      },
      {
        "source": "^\\s+const app = new Hono<Env>\\(\\);$",
        "flags": "m",
        "label": "Management Hono application"
      },
      {
        "source": "^export const exchangeSession = \\(input: ExchangeInput\\) =>$",
        "flags": "m",
        "label": "Access session exchange boundary"
      }
    ],
    "examples": [
      "export default app;",
      "export const createApp = (options: AppOptions = {}) => {",
      "  const app = new Hono<Env>();",
      "export const exchangeSession = (input: ExchangeInput) =>"
    ],
    "closesSurfaceIds": [
      "management-api-http"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-delivery-worker-registration",
    "description": "Detects the yoyou delivery Worker's ExportedHandler registration, handler factory, and login-state authentication gate.",
    "noiseTier": "precise",
    "filePatterns": [
      "workers/delivery/src/index.ts",
      "workers/delivery/src/handler.ts",
      "workers/delivery/src/login.ts"
    ],
    "patterns": [
      {
        "source": "^export default createHandler\\(\\) satisfies ExportedHandler<Env>;$",
        "flags": "m",
        "label": "Delivery Worker default handler"
      },
      {
        "source": "^export const createHandler = \\($",
        "flags": "m",
        "label": "Delivery handler factory"
      },
      {
        "source": "^export const matchesLoginState = \\($",
        "flags": "m",
        "label": "Delivery login-state gate"
      }
    ],
    "examples": [
      "export default createHandler() satisfies ExportedHandler<Env>;",
      "export const createHandler = (",
      "export const matchesLoginState = ("
    ],
    "closesSurfaceIds": [
      "site-delivery-http"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-admin-session-boundary",
    "description": "Detects the admin SPA's React session gate, in-memory session-store registration, and authenticated application mounting boundary.",
    "noiseTier": "precise",
    "filePatterns": [
      "apps/admin/src/main.tsx",
      "apps/admin/src/components/session-gate.tsx",
      "apps/admin/src/lib/runtime.ts",
      "apps/admin/src/lib/use-session.ts"
    ],
    "patterns": [
      {
        "source": "^export const SessionGate = \\(\\{$",
        "flags": "m",
        "label": "Admin session gate component"
      },
      {
        "source": "^\\s+queryFn: async \\(\\) => await runApi\\(session\\.ensure\\),$",
        "flags": "m",
        "label": "Session acquisition query"
      },
      {
        "source": "^export const session = makeSessionStore\\(browserFetch\\);$",
        "flags": "m",
        "label": "Browser session-store registration"
      },
      {
        "source": "^export const useSession = \\(\\): Session \\| null =>$",
        "flags": "m",
        "label": "Session-store React subscription"
      },
      {
        "source": "^\\s+<SessionGate>$",
        "flags": "m",
        "label": "Authenticated application mount"
      }
    ],
    "examples": [
      "export const SessionGate = ({",
      "    queryFn: async () => await runApi(session.ensure),",
      "export const session = makeSessionStore(browserFetch);",
      "export const useSession = (): Session | null =>",
      "          <SessionGate>"
    ],
    "closesSurfaceIds": [
      "admin-browser-application"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-mcp-stdio-transport",
    "description": "Detects the concrete Effect MCP stdio server registration and its Node process stdio adapter.",
    "noiseTier": "precise",
    "filePatterns": [
      "packages/cli/src/mcp.ts",
      "packages/cli/src/stdio.ts"
    ],
    "patterns": [
      {
        "source": "^\\s+McpServer\\.layerStdio\\(\\{$",
        "flags": "m",
        "label": "MCP stdio server layer"
      },
      {
        "source": "^export const processStdio: Layer\\.Layer<Stdio\\.Stdio> = Layer\\.succeed\\($",
        "flags": "m",
        "label": "Node process stdio adapter"
      }
    ],
    "examples": [
      "    McpServer.layerStdio({",
      "export const processStdio: Layer.Layer<Stdio.Stdio> = Layer.succeed("
    ],
    "closesSurfaceIds": [
      "yoyou-mcp-agent-tools"
    ]
  },
  {
    "version": 1,
    "slug": "yoyou-browser-client-registration",
    "description": "Detects the hosted-site browser client's public singleton, root composition factory, transport, capability factories, and live WebSocket implementation.",
    "noiseTier": "precise",
    "filePatterns": [
      "packages/client/src/index.ts",
      "packages/client/src/client.ts",
      "packages/client/src/transport.ts",
      "packages/client/src/db.ts",
      "packages/client/src/files.ts",
      "packages/client/src/ai.ts",
      "packages/client/src/warehouse.ts",
      "packages/client/src/rooms.ts",
      "packages/client/src/identity.ts",
      "packages/client/src/live.ts"
    ],
    "patterns": [
      {
        "source": "^export const yoyou = createClient\\(\\);$",
        "flags": "m",
        "label": "Default hosted-site client"
      },
      {
        "source": "^export const createClient = \\(options: ClientOptions = \\{\\}\\): YoyouClient => \\{$",
        "flags": "m",
        "label": "Browser client composition factory"
      },
      {
        "source": "^export const createTransport = \\(options: ClientOptions = \\{\\}\\): Transport => \\{$",
        "flags": "m",
        "label": "Same-origin transport factory"
      },
      {
        "source": "^export const createDatabase = \\(transport: Transport\\): Database => \\(\\{$",
        "flags": "m",
        "label": "Database capability factory"
      },
      {
        "source": "^export const createFiles = \\(transport: Transport\\): Files => \\(\\{$",
        "flags": "m",
        "label": "File capability factory"
      },
      {
        "source": "^export const createAi = \\(transport: Transport\\): Ai => \\(\\{$",
        "flags": "m",
        "label": "AI capability factory"
      },
      {
        "source": "^export const createWarehouse = \\(transport: Transport\\): Warehouse => \\(\\{$",
        "flags": "m",
        "label": "Warehouse capability factory"
      },
      {
        "source": "^export const createRooms = \\(transport: Transport\\): Rooms => \\(\\{$",
        "flags": "m",
        "label": "Room capability factory"
      },
      {
        "source": "^export const createIdentity = \\(transport: Transport\\): IdentityApi => \\(\\{$",
        "flags": "m",
        "label": "Identity capability factory"
      },
      {
        "source": "^export class LiveSocket \\{$",
        "flags": "m",
        "label": "Hosted-site live socket implementation"
      }
    ],
    "examples": [
      "export const yoyou = createClient();",
      "export const createClient = (options: ClientOptions = {}): YoyouClient => {",
      "export const createTransport = (options: ClientOptions = {}): Transport => {",
      "export const createDatabase = (transport: Transport): Database => ({",
      "export const createFiles = (transport: Transport): Files => ({",
      "export const createAi = (transport: Transport): Ai => ({",
      "export const createWarehouse = (transport: Transport): Warehouse => ({",
      "export const createRooms = (transport: Transport): Rooms => ({",
      "export const createIdentity = (transport: Transport): IdentityApi => ({",
      "export class LiveSocket {"
    ],
    "closesSurfaceIds": [
      "hosted-site-browser-client"
    ]
  }
];

export const generatedMatchersPlugin: DeepsecPlugin = {
  name: "deepsec-generated-matchers",
  matchers: compileDeclarativeMatchers(specs),
};
