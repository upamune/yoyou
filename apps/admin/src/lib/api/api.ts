/**
 * 管理 API のエンドポイント（docs/API.md）。どれも管理セッションの Bearer で呼ぶ。
 * 401 を受けたら（期限切れ・失効）1 度だけ交換し直して呼び直す。
 */
import { Effect } from "effect";
import type { Schema } from "effect";

import { ApiError } from "./api-error.ts";
import { request } from "./client.ts";
import type { ApiFailure, Fetch, Method, RequestOptions } from "./client.ts";
import {
  AuditList,
  CreatedInviteLinkSchema,
  Ignored,
  InviteLinkList,
  IssuedTokenSchema,
  RollbackResult,
  SiteDetailSchema,
  SiteList,
  TokenList,
} from "./schema.ts";
import type { Role, Scope, TokenKind, Visibility } from "./schema.ts";
import type { SessionStore } from "./session.ts";

const site = (name: string) => `/v1/sites/${encodeURIComponent(name)}`;

const isUnauthorized = (error: ApiFailure): boolean =>
  error instanceof ApiError && error.status === 401;

export interface InvitationInput {
  readonly email: string;
  readonly role: Role;
  readonly path?: string;
}

export interface InviteLinkInput {
  readonly role: Role;
  readonly path?: string;
  readonly expiresAt?: string;
  readonly maxUses?: number;
}

export interface TokenInput {
  readonly name: string;
  readonly namespaces: readonly string[];
  readonly scopes: readonly Scope[];
  readonly ownerEmail?: string;
  readonly expiresAt?: string;
}

export const makeApi = (fetcher: Fetch, session: SessionStore) => {
  const authed = <S extends Schema.Decoder<unknown>>(
    method: Method,
    path: string,
    schema: S,
    options: Omit<RequestOptions, "token"> = {}
  ): Effect.Effect<S["Type"], ApiFailure> => {
    const once = (token: string) =>
      request(fetcher, method, path, schema, { ...options, token });

    // keepalive で送るもの（遅らせた失効など）は、ページを離れる間際でも交換を待たずに送る。
    const acquire =
      options.keepalive === true ? session.usable : session.ensure;

    return acquire.pipe(
      Effect.flatMap((current) => once(current.token)),
      Effect.catchIf(isUnauthorized, () =>
        session.refresh.pipe(Effect.flatMap((current) => once(current.token)))
      )
    );
  };

  return {
    audit: (query: { readonly site?: string; readonly limit: number }) =>
      authed("GET", "/v1/audit", AuditList, {
        query: { limit: String(query.limit), site: query.site },
      }),

    createInviteLink: (name: string, input: InviteLinkInput) =>
      authed("POST", `${site(name)}/invite-links`, CreatedInviteLinkSchema, {
        json: input,
      }),

    deleteInvitation: (name: string, email: string, path: string | null) =>
      authed(
        "DELETE",
        `${site(name)}/invitations/${encodeURIComponent(email)}`,
        Ignored,
        {
          keepalive: true,
          query: { path: path ?? undefined },
        }
      ),

    deletePathRule: (name: string, path: string) =>
      authed("DELETE", `${site(name)}/path-rules`, Ignored, {
        keepalive: true,
        query: { path },
      }),

    inviteLinks: (name: string) =>
      authed("GET", `${site(name)}/invite-links`, InviteLinkList),

    issueToken: (input: TokenInput) =>
      authed("POST", "/v1/tokens", IssuedTokenSchema, { json: input }),

    putInvitation: (name: string, input: InvitationInput) =>
      authed("PUT", `${site(name)}/invitations`, Ignored, { json: input }),

    putPathRule: (name: string, path: string, visibility: Visibility) =>
      authed("PUT", `${site(name)}/path-rules`, Ignored, {
        json: { path, visibility },
      }),

    revokeInviteLink: (name: string, id: string) =>
      authed(
        "DELETE",
        `${site(name)}/invite-links/${encodeURIComponent(id)}`,
        Ignored,
        {
          keepalive: true,
        }
      ),

    revokeToken: (id: string) =>
      authed("DELETE", `/v1/tokens/${encodeURIComponent(id)}`, Ignored, {
        keepalive: true,
      }),

    rollback: (name: string, revision: number) =>
      authed("POST", `${site(name)}/rollback`, RollbackResult, {
        json: { revision },
      }),

    setPublication: (
      name: string,
      publishFrom: string | null,
      publishUntil: string | null
    ) =>
      authed("PUT", `${site(name)}/publication`, Ignored, {
        json: { publishFrom, publishUntil },
      }),

    setVisibility: (name: string, visibility: Visibility) =>
      authed("PUT", `${site(name)}/visibility`, Ignored, {
        json: { visibility },
      }),

    site: (name: string) => authed("GET", site(name), SiteDetailSchema),

    sites: () => authed("GET", "/v1/sites", SiteList),

    tokens: (kind: TokenKind) =>
      authed("GET", "/v1/tokens", TokenList, { query: { kind } }),
  };
};
