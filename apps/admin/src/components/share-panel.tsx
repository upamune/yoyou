/**
 * 共有パネル。サイト全体か、あるパス（パス規則）について、公開範囲・招待・招待リンク・見え方をまとめて扱う。
 * 一覧の行・サイト詳細・⌘K・ショートカット（s）から開く。
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { SubmitEvent, ReactNode } from "react";

import {
  useInvitationPending,
  usePathRuleDeleting,
  usePathRulePending,
  useVisibilityPending,
} from "../lib/acl-coordinator.ts";
import { errorMessage } from "../lib/api/client.ts";
import type {
  CreatedInviteLink,
  Invitation,
  InviteLink,
  Role,
  SiteDetail,
  Visibility,
} from "../lib/api/schema.ts";
import { formatRelative } from "../lib/format.ts";
import { roleOf } from "../lib/invitations.ts";
import {
  activeFirst,
  DEFAULT_EXPIRY_DAYS,
  EXPIRY_PRESETS,
  expiresAtAfterDays,
  isLinkFor,
} from "../lib/invite-links.ts";
import {
  useCreateInviteLink,
  useDeleteInvitation,
  useDeletePathRule,
  usePutInvitation,
  usePutPathRule,
  useRevokeInviteLink,
  useSetVisibility,
} from "../lib/mutations.ts";
import { maybe } from "../lib/optional.ts";
import { linksQuery, siteQuery } from "../lib/queries.ts";
import { ui, useUi } from "../lib/ui-store.ts";
import type { ShareTarget } from "../lib/ui-store.ts";
import { useNow } from "../lib/use-now.ts";
import { usePermissions } from "../lib/use-session.ts";
import {
  VISIBILITIES,
  VISIBILITY_HINT,
  VISIBILITY_LABEL,
  effectiveVisibility,
  openUrl,
} from "../lib/visibility.ts";
import { CopyButton } from "./copy-button.tsx";
import { EmptyState } from "./empty-state.tsx";
import {
  ExternalIcon,
  LinkIcon,
  MailIcon,
  QrIcon,
  ShieldIcon,
  TrashIcon,
} from "./icons.tsx";
import { InvitePreview } from "./invite-preview.tsx";
import { QrCode } from "./qr-code.tsx";
import { LinkStatusBadge, ROLE_OPTIONS } from "./sharing.tsx";
import { Button, buttonClass } from "./ui/button.tsx";
import { Dialog, SheetContent } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Segmented } from "./ui/segmented.tsx";
import { Select } from "./ui/select.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { VisibilityIcon } from "./visibility.tsx";

const VISIBILITY_SEGMENTS = VISIBILITIES.map((visibility) => ({
  label: (
    <>
      <VisibilityIcon visibility={visibility} />
      {VISIBILITY_LABEL[visibility]}
    </>
  ),
  title: VISIBILITY_HINT[visibility],
  value: visibility,
}));

const Section = ({
  title,
  aside,
  children,
}: {
  readonly title: string;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) => (
  <section className="border-line space-y-3 border-b px-5 py-4 last:border-b-0">
    <div className="flex h-6 items-center justify-between gap-2">
      <h3 className="text-fg-subtle text-xs font-medium tracking-wide uppercase">
        {title}
      </h3>
      {aside}
    </div>
    {children}
  </section>
);

const targetUrl = (site: SiteDetail, path: string | null) =>
  path === null ? site.url : `${site.url.replace(/\/$/u, "")}${path}`;

// --- 公開範囲 -----------------------------------------------------------------

const visibilityNote = (input: {
  readonly current: Visibility;
  readonly deleting: boolean;
  readonly inherited: boolean;
  readonly siteVisibility: Visibility;
}): string => {
  if (input.deleting) {
    return "このパス規則を外しています。取り消すにはトーストの「元に戻す」を押してください。";
  }

  const base = `${VISIBILITY_HINT[input.current]}が見られます。`;

  return input.inherited
    ? `${base}いまはサイト全体の設定（${VISIBILITY_LABEL[input.siteVisibility]}）を引き継いでいます。`
    : base;
};

const SiteVisibilitySection = ({ site }: { readonly site: SiteDetail }) => {
  const setVisibility = useSetVisibility();
  const disabled = useVisibilityPending(site.name);

  return (
    <Section title="公開範囲">
      <Segmented
        className="w-full"
        disabled={disabled}
        label="公開範囲"
        onChange={(visibility) => {
          if (!disabled) {
            setVisibility.mutate({
              previous: site.visibility,
              site: site.name,
              visibility,
            });
          }
        }}
        options={VISIBILITY_SEGMENTS}
        value={site.visibility}
      />
      <p className="text-fg-muted text-xs">
        {visibilityNote({
          current: site.visibility,
          deleting: false,
          inherited: false,
          siteVisibility: site.visibility,
        })}
      </p>
    </Section>
  );
};

const PathVisibilitySection = ({
  site,
  path,
}: {
  readonly site: SiteDetail;
  readonly path: string;
}) => {
  const putRule = usePutPathRule();
  const deleteRule = useDeletePathRule();
  const disabled = usePathRulePending(site.name, path);
  const deleting = usePathRuleDeleting(site.name, path);
  const rule = site.pathRules.find((item) => item.pathPrefix === path);

  const current =
    rule?.visibility ??
    effectiveVisibility(site.visibility, site.pathRules, path);

  const removeButton =
    rule === undefined ? null : (
      <Button
        disabled={disabled}
        onClick={() => deleteRule(site.name, path)}
        size="sm"
        variant="ghost"
      >
        規則を外す
      </Button>
    );

  return (
    <Section aside={removeButton} title="公開範囲">
      <Segmented
        className="w-full"
        disabled={disabled}
        label="公開範囲"
        onChange={(visibility) => {
          if (!disabled) {
            putRule.mutate({
              path,
              previous: rule?.visibility ?? null,
              site: site.name,
              visibility,
            });
          }
        }}
        options={VISIBILITY_SEGMENTS}
        value={current}
      />
      <p className="text-fg-muted text-xs">
        {visibilityNote({
          current,
          deleting,
          inherited: rule === undefined,
          siteVisibility: site.visibility,
        })}
      </p>
    </Section>
  );
};

const VisibilitySection = ({
  site,
  path,
}: {
  readonly site: SiteDetail;
  readonly path: string | null;
}) =>
  path === null ? (
    <SiteVisibilitySection site={site} />
  ) : (
    <PathVisibilitySection path={path} site={site} />
  );

// --- 招待（メール） ---------------------------------------------------------------

const InviteForm = ({
  site,
  path,
}: {
  readonly site: SiteDetail;
  readonly path: string | null;
}) => {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const invite = usePutInvitation();
  const trimmed = email.trim();
  const targetPending = useInvitationPending(site.name, path, trimmed);
  const busy = invite.isPending || (trimmed !== "" && targetPending);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();

    if (trimmed === "" || busy) {
      return;
    }

    invite.mutate(
      {
        email: trimmed,
        previous: roleOf(site.invitations, trimmed, path),
        role,
        site: site.name,
        ...maybe("path", path),
      },
      { onSuccess: () => setEmail("") }
    );
  };

  return (
    <form className="flex gap-2" onSubmit={submit}>
      <Input
        aria-label="招待するメールアドレス"
        autoComplete="off"
        inputMode="email"
        name="email"
        onChange={(event) => setEmail(event.target.value)}
        placeholder="name@example.com"
        spellCheck={false}
        type="email"
        value={email}
      />
      <Select
        className="w-24"
        label="ロール"
        onChange={setRole}
        options={ROLE_OPTIONS}
        value={role}
      />
      <Button disabled={trimmed === "" || busy} type="submit" variant="primary">
        招待
      </Button>
    </form>
  );
};

const PersonRow = ({
  email,
  role,
  note,
  disabled = false,
  onRole,
  onRemove,
}: {
  readonly email: string;
  readonly role: Role | "owner";
  readonly note?: string;
  readonly disabled?: boolean;
  readonly onRole?: (role: Role) => void;
  readonly onRemove?: () => void;
}) => (
  <li className="flex h-(--row-h) items-center gap-2 px-3">
    <span className="bg-raised text-fg-muted flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium uppercase">
      {email.slice(0, 1)}
    </span>
    <span className="min-w-0 flex-1">
      <span className="text-fg block truncate text-sm">{email}</span>
      {note === undefined ? null : (
        <span className="text-fg-subtle block truncate text-xs">{note}</span>
      )}
    </span>
    {role === "owner" || onRole === undefined ? (
      <span className="text-fg-subtle px-2 text-xs">
        {role === "owner" ? "所有者" : role}
      </span>
    ) : (
      <Select
        className="h-7 w-24"
        disabled={disabled}
        label={`${email} のロール`}
        onChange={onRole}
        options={ROLE_OPTIONS}
        value={role}
      />
    )}
    {onRemove === undefined ? null : (
      <Tooltip content="招待を外す">
        <Button
          aria-label={`${email} の招待を外す`}
          disabled={disabled}
          onClick={onRemove}
          size="icon"
          variant="ghost"
        >
          <TrashIcon />
        </Button>
      </Tooltip>
    )}
  </li>
);

const InvitePersonRow = ({
  site,
  invite,
  note,
}: {
  readonly site: string;
  readonly invite: Invitation;
  readonly note?: string;
}) => {
  const put = usePutInvitation();
  const remove = useDeleteInvitation();
  const pending = useInvitationPending(site, invite.path, invite.email);

  return (
    <PersonRow
      disabled={pending}
      email={invite.email}
      note={note}
      onRemove={() =>
        remove.mutate({
          email: invite.email,
          path: invite.path,
          role: invite.role,
          site,
        })
      }
      onRole={(role) =>
        put.mutate({
          email: invite.email,
          previous: invite.role,
          role,
          site,
          ...maybe("path", invite.path),
        })
      }
      role={invite.role}
    />
  );
};

const PeopleSection = ({
  site,
  path,
}: {
  readonly site: SiteDetail;
  readonly path: string | null;
}) => {
  const invitations = site.invitations ?? [];
  const own = invitations.filter((invite) => invite.path === path);

  const inherited =
    path === null ? [] : invitations.filter((invite) => invite.path === null);

  const hasRule =
    path === null || site.pathRules.some((rule) => rule.pathPrefix === path);

  return (
    <Section title="招待">
      {hasRule ? (
        <InviteForm path={path} site={site} />
      ) : (
        <p className="border-line text-fg-muted rounded-md border border-dashed px-3 py-2 text-xs">
          パス単位の招待はパス規則に紐づきます。上で公開範囲を決めると、このパスに招待できます。
        </p>
      )}
      <ul className="divide-line border-line divide-y rounded-lg border">
        {site.ownerEmail === null ? null : (
          <PersonRow email={site.ownerEmail} role="owner" />
        )}
        {own.map((invite) => (
          <InvitePersonRow
            invite={invite}
            key={`${invite.path ?? ""}:${invite.email}`}
            site={site.name}
          />
        ))}
        {inherited.map((invite) => (
          <InvitePersonRow
            invite={invite}
            key={`${invite.path ?? ""}:${invite.email}`}
            note="サイト全体の招待"
            site={site.name}
          />
        ))}
        {own.length === 0 && inherited.length === 0 ? (
          <li className="text-fg-subtle flex h-(--row-h) items-center gap-2 px-3 text-sm">
            <MailIcon className="size-3.5" />
            まだ誰も招待していません
          </li>
        ) : null}
      </ul>
    </Section>
  );
};

// --- 招待リンク ---------------------------------------------------------------

const CreatedLink = ({
  link,
  onDone,
}: {
  readonly link: CreatedInviteLink;
  readonly onDone: () => void;
}) => {
  const [showQr, setShowQr] = useState(false);

  return (
    <div className="border-accent/40 bg-accent-soft/40 space-y-3 rounded-lg border p-3">
      <p className="text-fg-muted text-xs">
        このリンクは今だけ表示されます（API には保存されません）。{link.role}{" "}
        として最大 {link.maxUses} 人が参加できます。
      </p>
      <div className="flex items-center gap-2">
        <code className="border-line bg-canvas text-fg min-w-0 flex-1 truncate rounded-md border px-2 py-1.5 font-mono text-xs select-all">
          {link.url}
        </code>
        <CopyButton label="リンクをコピー" showLabel={false} text={link.url} />
        <Tooltip content={showQr ? "QR を隠す" : "QR コードを表示"}>
          <Button
            aria-label="QR コードを表示"
            aria-pressed={showQr}
            onClick={() => setShowQr((value) => !value)}
            size="icon"
          >
            <QrIcon />
          </Button>
        </Tooltip>
      </div>
      {showQr ? (
        <div className="flex justify-center py-1">
          <QrCode value={link.url} />
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button onClick={onDone} size="sm" variant="ghost">
          閉じる
        </Button>
      </div>
    </div>
  );
};

const NewLinkForm = ({
  site,
  path,
}: {
  readonly site: string;
  readonly path: string | null;
}) => {
  const [role, setRole] = useState<Role>("viewer");
  const [days, setDays] = useState<string>(String(DEFAULT_EXPIRY_DAYS));
  const [uses, setUses] = useState("1");
  const [created, setCreated] = useState<CreatedInviteLink | null>(null);
  const create = useCreateInviteLink(site);
  const maxUses = Number(uses);

  const validUses =
    Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 1000;

  if (created !== null) {
    return <CreatedLink link={created} onDone={() => setCreated(null)} />;
  }

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    create.mutate(
      {
        expiresAt: expiresAtAfterDays(Number(days), Date.now()),
        maxUses,
        role,
        ...maybe("path", path),
      },
      { onSuccess: setCreated }
    );
  };

  return (
    <form
      className="grid grid-cols-[1fr_1fr_5rem_auto] items-end gap-2"
      onSubmit={submit}
    >
      <label className="text-fg-subtle space-y-1 text-xs">
        ロール
        <Select
          className="w-full"
          label="リンクのロール"
          onChange={setRole}
          options={ROLE_OPTIONS}
          value={role}
        />
      </label>
      <label className="text-fg-subtle space-y-1 text-xs">
        期限
        <Select
          className="w-full"
          label="リンクの期限"
          onChange={setDays}
          options={EXPIRY_PRESETS.map((preset) => ({
            label: preset.label,
            value: String(preset.days),
          }))}
          value={days}
        />
      </label>
      <label className="text-fg-subtle space-y-1 text-xs">
        人数
        <Input
          aria-invalid={!validUses}
          data-numeric
          inputMode="numeric"
          max={1000}
          min={1}
          onChange={(event) => setUses(event.target.value)}
          type="number"
          value={uses}
        />
      </label>
      <Button
        disabled={!validUses || create.isPending}
        type="submit"
        variant="primary"
      >
        <LinkIcon />
        発行
      </Button>
    </form>
  );
};

const LinkRow = ({ link }: { readonly link: InviteLink }) => {
  const revoke = useRevokeInviteLink();
  const now = useNow();

  return (
    <li className="flex h-(--row-h) items-center gap-2 px-3 text-sm">
      <LinkStatusBadge status={link.status} />
      <span className="text-fg">{link.role}</span>
      <span className="text-fg-subtle text-xs" data-numeric>
        {link.useCount}/{link.maxUses} 人
      </span>
      <time
        className="text-fg-subtle ml-auto text-xs"
        dateTime={link.expiresAt}
        title={link.expiresAt}
      >
        {link.status === "active"
          ? `${formatRelative(link.expiresAt, now)}まで`
          : formatRelative(link.createdAt, now)}
      </time>
      {link.status === "active" ? (
        <Tooltip content="失効させる">
          <Button
            aria-label="招待リンクを失効させる"
            onClick={() => revoke(link)}
            size="icon"
            variant="ghost"
          >
            <TrashIcon />
          </Button>
        </Tooltip>
      ) : (
        <span className="size-(--control-h)" />
      )}
    </li>
  );
};

const LinksSection = ({
  site,
  path,
}: {
  readonly site: SiteDetail;
  readonly path: string | null;
}) => {
  const links = useQuery(linksQuery(site.name));

  const hasRule =
    path === null || site.pathRules.some((rule) => rule.pathPrefix === path);

  const mine = activeFirst(
    (links.data ?? []).filter((link) => isLinkFor(link, path))
  );

  return (
    <Section title="招待リンク">
      {hasRule ? (
        <NewLinkForm path={path} site={site.name} />
      ) : (
        <p className="text-fg-muted text-xs">
          公開範囲を決めると、このパスの招待リンクを発行できます。
        </p>
      )}
      {links.isError ? (
        <p className="text-danger text-xs">{errorMessage(links.error)}</p>
      ) : null}
      {mine.length === 0 ? null : (
        <ul
          className="divide-line border-line divide-y rounded-lg border"
          aria-label="招待リンク"
        >
          {mine.map((link) => (
            <LinkRow key={link.id} link={link} />
          ))}
        </ul>
      )}
    </Section>
  );
};

// --- 本体 ---------------------------------------------------------------------

export const ShareBody = ({ target }: { readonly target: ShareTarget }) => {
  const site = useQuery(siteQuery(target.site));
  const can = usePermissions();

  if (site.isPending) {
    return (
      <div className="space-y-3 p-5">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (site.isError) {
    return (
      <EmptyState icon={<ShieldIcon />} title="サイトを読めませんでした">
        {errorMessage(site.error)}
      </EmptyState>
    );
  }

  const detail = site.data;
  const url = targetUrl(detail, target.path);

  return (
    <>
      <div className="border-line flex items-center gap-2 border-b px-5 py-3">
        <code
          className="text-fg-muted min-w-0 flex-1 truncate font-mono text-xs"
          title={url}
        >
          {url}
        </code>
        <CopyButton
          label="URL をコピー"
          showLabel={false}
          size="icon"
          text={url}
          variant="ghost"
        />
        <a
          aria-label="新しいタブで開く"
          className={buttonClass("ghost", "icon")}
          href={openUrl(detail, target.path ?? "/")}
          rel="noreferrer"
          target="_blank"
        >
          <ExternalIcon />
        </a>
      </div>
      {can.share ? (
        <>
          <VisibilitySection path={target.path} site={detail} />
          <PeopleSection path={target.path} site={detail} />
          <LinksSection path={target.path} site={detail} />
        </>
      ) : (
        <p className="border-line text-fg-muted border-b px-5 py-4 text-sm">
          公開範囲と招待を変えるには share か admin
          の権限が要ります（ADMIN_EMAILS に入っている人だけ）。
        </p>
      )}
      <Section title="招待された人の見え方">
        <InvitePreview
          path={target.path}
          rules={detail.pathRules}
          siteUrl={detail.url}
          siteVisibility={detail.visibility}
        />
      </Section>
    </>
  );
};

const titleOf = (target: ShareTarget | null) =>
  target === null ? "共有" : `${target.site} を共有`;

/** どの画面からでも開ける共有パネル（ui-store の share）。 */
export const SharePanel = () => {
  const target = useUi((state) => state.share);
  const [last, setLast] = useState<ShareTarget | null>(target);

  // 閉じるアニメーションの間も中身を残す。
  if (target !== null && target !== last) {
    setLast(target);
  }

  const shown = target ?? last;

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          ui.closeShare();
        }
      }}
      open={target !== null}
    >
      <SheetContent
        description={
          shown?.path === null || shown === null ? (
            "サイト全体の公開範囲・招待・招待リンク"
          ) : (
            <span>
              パス <code className="text-fg font-mono">{shown.path}</code>{" "}
              の公開範囲・招待・招待リンク
            </span>
          )
        }
        title={titleOf(shown)}
      >
        {shown === null ? null : (
          <ShareBody key={`${shown.site}:${shown.path ?? ""}`} target={shown} />
        )}
      </SheetContent>
    </Dialog>
  );
};
