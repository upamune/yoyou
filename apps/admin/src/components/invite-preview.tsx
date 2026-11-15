/** 招待された側の見え方（viewer / editor で何が見え、何ができるか）。 */
import { useState } from "react";

import { previewInvite } from "../lib/access-preview.ts";
import type { PathRule, Role, Visibility } from "../lib/api/schema.ts";
import { cn } from "../lib/cn.ts";
import { CheckIcon, EyeIcon, LockIcon, XIcon } from "./icons.tsx";
import { Segmented } from "./ui/segmented.tsx";
import { VisibilityBadge } from "./visibility.tsx";

const ROLE_OPTIONS = [
  { label: "viewer", value: "viewer" },
  { label: "editor", value: "editor" },
] as const;

const Mark = ({ allowed }: { readonly allowed: boolean }) =>
  allowed ? (
    <CheckIcon aria-label="できる" className="text-ok size-3.5" />
  ) : (
    <XIcon aria-label="できない" className="text-fg-subtle size-3.5" />
  );

export const InvitePreview = ({
  siteVisibility,
  rules,
  path,
  siteUrl,
}: {
  readonly siteVisibility: Visibility;
  readonly rules: readonly PathRule[];
  readonly path: string | null;
  readonly siteUrl: string;
}) => {
  const [role, setRole] = useState<Role>("viewer");
  const preview = previewInvite(siteVisibility, rules, { path, role });
  const origin = siteUrl.replace(/\/$/u, "");

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-fg-muted text-xs">
          {path === null ? (
            "サイト全体"
          ) : (
            <code className="text-fg">{path}</code>
          )}{" "}
          に招待された人から見ると
        </p>
        <Segmented
          label="プレビューするロール"
          onChange={setRole}
          options={ROLE_OPTIONS}
          value={role}
        />
      </div>
      <ul
        className="divide-line border-line divide-y overflow-hidden rounded-lg border"
        aria-label="区画ごとの見え方"
      >
        {preview.areas.map((area) => (
          <li
            className="flex h-(--row-h) items-center gap-2 px-3 text-sm"
            key={area.path}
          >
            {area.canView ? (
              <EyeIcon aria-label="見られる" className="text-ok size-3.5" />
            ) : (
              <LockIcon
                aria-label="見られない"
                className="text-fg-subtle size-3.5"
              />
            )}
            <code
              className={cn(
                "min-w-0 flex-1 truncate font-mono text-xs",
                area.canView
                  ? "text-fg"
                  : "text-fg-subtle decoration-fg-subtle/50 line-through"
              )}
              title={`${origin}${area.path}`}
            >
              {area.path}
            </code>
            {area.covered ? null : (
              <span className="text-fg-subtle text-xs">招待の対象外</span>
            )}
            <VisibilityBadge visibility={area.visibility} />
          </li>
        ))}
      </ul>
      <ul className="space-y-1.5" aria-label="できること">
        {preview.capabilities.map((capability) => (
          <li className="flex items-start gap-2 text-sm" key={capability.key}>
            <span className="mt-0.5">
              <Mark allowed={capability.allowed} />
            </span>
            <span className={capability.allowed ? "text-fg" : "text-fg-muted"}>
              {capability.label}
            </span>
            <span className="text-fg-subtle ml-auto text-right text-xs">
              {capability.note}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};
