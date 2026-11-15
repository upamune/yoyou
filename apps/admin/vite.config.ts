/**
 * 管理 Web UI のビルドと開発サーバ。
 *
 * 開発時は /api/* を API Worker の dev サーバ（YOYOU_API_URL、既定 http://localhost:8787）に中継する。
 * 手元には Access が無いので、YOYOU_DEV_TOKEN（手元の API に発行した admin の API トークン）があれば
 * POST /api/v1/session をここで受けて、そのトークンを管理セッションの形で返す（ビルドには入らない）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { Option, Schema } from "effect";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const API_URL = process.env.YOYOU_API_URL ?? "http://localhost:8787";

const DEV_SESSION_TTL_MS = 15 * 60 * 1000;

// 手元の API の /v1/me の応答（開発用のみ。本番の交換は API Worker が検証する）。
const DevMeSchema = Schema.Struct({
  id: Schema.String,
  namespaces: Schema.Array(Schema.String),
  ownerEmail: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
});

const decodeDevMe = Schema.decodeUnknownOption(
  Schema.fromJsonString(DevMeSchema)
);

const decodeJsonBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

const sendJson = (
  response: ServerResponse,
  status: number,
  body: typeof Schema.Json.Type
) => {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
};

const badGateway = (message: string) => ({
  body: { error: "BadGateway", message },
  status: 502,
});

const devSession = async (token: string) => {
  const me = await fetch(`${API_URL}/v1/me`, {
    headers: { authorization: `Bearer ${token}` },
  });

  const text = await me.text();

  if (!me.ok) {
    return {
      body: Option.getOrElse(decodeJsonBody(text), () => ({
        error: "BadGateway",
        message: text,
      })),
      status: me.status,
    };
  }

  const info = decodeDevMe(text);

  if (Option.isNone(info)) {
    return badGateway(`API（${API_URL}）の /v1/me の応答を読めません`);
  }

  return {
    body: {
      admin: info.value.scopes.includes("admin"),
      email: info.value.ownerEmail ?? "dev@localhost",
      expiresAt: new Date(Date.now() + DEV_SESSION_TTL_MS).toISOString(),
      id: info.value.id,
      namespaces: info.value.namespaces,
      scopes: info.value.scopes,
      token,
    },
    status: 201,
  };
};

const handleDevSession = async (
  request: IncomingMessage,
  response: ServerResponse,
  token: string
) => {
  if (request.method === "DELETE") {
    sendJson(response, 200, {});

    return;
  }

  const result = await devSession(token);

  sendJson(response, result.status, result.body);
};

/** 開発用: Access の代わりに YOYOU_DEV_TOKEN で管理セッションを返す。 */
const devSessionPlugin = (): Plugin => ({
  apply: "serve",
  configureServer: (server) => {
    const token = process.env.YOYOU_DEV_TOKEN;

    if (token === undefined || token === "") {
      return;
    }

    server.middlewares.use("/api/v1/session", (request, response) => {
      handleDevSession(request, response, token).catch(() => {
        sendJson(response, 502, {
          error: "BadGateway",
          message: `API（${API_URL}）に接続できません`,
        });
      });
    });
  },
  name: "yoyou-dev-session",
});

export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        // 変わりにくいライブラリを分け、デプロイのたびに読み直すのをアプリの部分だけにする。
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/u,
            },
            { name: "effect", test: /node_modules[\\/]effect[\\/]/u },
            { name: "tanstack", test: /node_modules[\\/]@tanstack[\\/]/u },
            {
              name: "ui",
              test: /node_modules[\\/](?:@base-ui|@floating-ui|cmdk|sonner|@radix-ui)[\\/]/u,
            },
          ],
        },
      },
    },
    sourcemap: true,
    target: "es2022",
  },
  plugins: [react(), tailwindcss(), devSessionPlugin()],
  server: {
    proxy: {
      "/api": {
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/u, ""),
        target: API_URL,
      },
    },
  },
});
