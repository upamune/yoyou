/** 公開範囲（サイト・パス単位）と招待（メール・パス単位）の管理。変更はすぐ画面に反映する（楽観的更新）。 */
import { useState } from "react";
import type { SubmitEvent, ReactNode } from "react";

import { EmptyState } from "../../components/empty-state.tsx";
import {
  FolderIcon,
  MailIcon,
  PlusIcon,
  ShareIcon,
  TrashIcon,
} from "../../components/icons.tsx";
import { ROLE_OPTIONS } from "../../components/sharing.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Select } from "../../components/ui/select.tsx";
import { Tooltip } from "../../components/ui/tooltip.tsx";
import { VISIBILITY_OPTIONS } from "../../components/visibility.tsx";
import {
  useInvitationPending,
  usePathRulePending,
  useVisibilityPending,
} from "../../lib/acl-coordinator.ts";
import type {
  Invitation,
  PathRule,
  Role,
  SiteDetail,
  Visibility,
} from "../../lib/api/schema.ts";
import { roleOf } from "../../lib/invitations.ts";
import {
  useDeleteInvitation,
  useDeletePathRule,
  usePutInvitation,
  usePutPathRule,
  useSetPublication,
  useSetVisibility,
} from "../../lib/mutations.ts";
import { maybe } from "../../lib/optional.ts";
import { ui } from "../../lib/ui-store.ts";
import { pathRuleProblem } from "../../lib/visibility.ts";

const Section = ({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) => (
  <section className="space-y-3">
    <div>
      <h2 className="text-sm font-medium">{title}</h2>
      <p className="text-fg-subtle text-xs">{description}</p>
    </div>
    {children}
  </section>
);

const RuleRow = ({
  site,
  rule,
}: {
  readonly site: SiteDetail;
  readonly rule: PathRule;
}) => {
  const put = usePutPathRule();
  const remove = useDeletePathRule();
  const pending = usePathRulePending(site.name, rule.pathPrefix);

  const invites = (site.invitations ?? []).filter(
    (invite) => invite.path === rule.pathPrefix
  ).length;

  return (
    <li className="flex h-(--row-h) items-center gap-2 px-3">
      <FolderIcon className="text-fg-subtle size-3.5 shrink-0" />
      <code className="text-fg min-w-0 flex-1 truncate font-mono text-xs">
        {rule.pathPrefix}
      </code>
      <span className="text-fg-subtle hidden text-xs sm:inline" data-numeric>
        招待 {invites}
      </span>
      <Select
        className="h-7 w-32"
        disabled={pending}
        label={`${rule.pathPrefix} の公開範囲`}
        onChange={(visibility: Visibility) =>
          put.mutate({
            path: rule.pathPrefix,
            previous: rule.visibility,
            site: site.name,
            visibility,
          })
        }
        options={VISIBILITY_OPTIONS}
        value={rule.visibility}
      />
      <Tooltip content="このパスを共有">
        <Button
          aria-label={`${rule.pathPrefix} を共有`}
          onClick={() =>
            ui.openShare({ path: rule.pathPrefix, site: site.name })
          }
          size="icon"
          variant="ghost"
        >
          <ShareIcon />
        </Button>
      </Tooltip>
      <Tooltip content="規則を外す（このパスの招待も消え、招待リンクは使えなくなる）">
        <Button
          aria-label={`${rule.pathPrefix} の規則を外す`}
          disabled={pending}
          onClick={() => remove(site.name, rule.pathPrefix)}
          size="icon"
          variant="ghost"
        >
          <TrashIcon />
        </Button>
      </Tooltip>
    </li>
  );
};

const NewRuleForm = ({ site }: { readonly site: SiteDetail }) => {
  const [path, setPath] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("invited");
  const put = usePutPathRule();
  const targetPending = usePathRulePending(site.name, path);
  const problem = path === "" ? null : pathRuleProblem(path);
  const exists = site.pathRules.some((rule) => rule.pathPrefix === path);
  const busy = put.isPending || (path !== "" && targetPending);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();

    if (path === "" || problem !== null || busy) {
      return;
    }

    put.mutate(
      {
        path,
        previous:
          site.pathRules.find((rule) => rule.pathPrefix === path)?.visibility ??
          null,
        site: site.name,
        visibility,
      },
      { onSuccess: () => setPath("") }
    );
  };

  return (
    <form className="space-y-1" onSubmit={submit}>
      <div className="flex gap-2">
        <Input
          aria-describedby="new-rule-hint"
          aria-invalid={problem !== null}
          aria-label="パス"
          autoComplete="off"
          className="font-mono"
          onChange={(event) => setPath(event.target.value)}
          placeholder="/docs/"
          spellCheck={false}
          value={path}
        />
        <Select
          className="w-32"
          label="新しい規則の公開範囲"
          onChange={setVisibility}
          options={VISIBILITY_OPTIONS}
          value={visibility}
        />
        <Button
          disabled={path === "" || problem !== null || busy}
          type="submit"
        >
          <PlusIcon />
          {exists ? "変更" : "追加"}
        </Button>
      </div>
      <p
        className={
          problem === null ? "text-fg-subtle text-xs" : "text-danger text-xs"
        }
        id="new-rule-hint"
      >
        {problem ??
          "/ で終われば前方一致（/docs/ は /docs/ 以下）、そうでなければそのパス自身とその配下"}
      </p>
    </form>
  );
};

const InvitationRow = ({
  site,
  invite,
}: {
  readonly site: string;
  readonly invite: Invitation;
}) => {
  const put = usePutInvitation();
  const remove = useDeleteInvitation();
  const pending = useInvitationPending(site, invite.path, invite.email);

  return (
    <li className="flex h-(--row-h) items-center gap-2 px-3">
      <MailIcon className="text-fg-subtle size-3.5 shrink-0" />
      <span className="text-fg min-w-0 flex-1 truncate text-sm">
        {invite.email}
      </span>
      {invite.path === null ? (
        <span className="text-fg-subtle text-xs">サイト全体</span>
      ) : (
        <code className="text-fg-muted truncate font-mono text-xs">
          {invite.path}
        </code>
      )}
      <Select
        className="h-7 w-24"
        disabled={pending}
        label={`${invite.email} のロール`}
        onChange={(role: Role) =>
          put.mutate({
            email: invite.email,
            previous: invite.role,
            role,
            site,
            ...maybe("path", invite.path),
          })
        }
        options={ROLE_OPTIONS}
        value={invite.role}
      />
      <Tooltip content="招待を外す">
        <Button
          aria-label={`${invite.email} の招待を外す`}
          disabled={pending}
          onClick={() =>
            remove.mutate({
              email: invite.email,
              path: invite.path,
              role: invite.role,
              site,
            })
          }
          size="icon"
          variant="ghost"
        >
          <TrashIcon />
        </Button>
      </Tooltip>
    </li>
  );
};

const NewInvitationForm = ({ site }: { readonly site: SiteDetail }) => {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [scope, setScope] = useState("");
  const put = usePutInvitation();
  const trimmed = email.trim();
  const targetPath = scope === "" ? null : scope;
  const targetPending = useInvitationPending(site.name, targetPath, trimmed);
  const busy = put.isPending || (trimmed !== "" && targetPending);

  const scopes = [
    { label: "サイト全体", value: "" },
    ...site.pathRules.map((rule) => ({
      label: rule.pathPrefix,
      value: rule.pathPrefix,
    })),
  ];

  const submit = (event: SubmitEvent) => {
    event.preventDefault();

    if (trimmed === "" || busy) {
      return;
    }

    put.mutate(
      {
        email: trimmed,
        previous: roleOf(site.invitations, trimmed, targetPath),
        role,
        site: site.name,
        ...maybe("path", targetPath),
      },
      { onSuccess: () => setEmail("") }
    );
  };

  return (
    <form className="flex flex-wrap gap-2" onSubmit={submit}>
      <Input
        aria-label="招待するメールアドレス"
        autoComplete="off"
        className="min-w-56 flex-1"
        inputMode="email"
        onChange={(event) => setEmail(event.target.value)}
        placeholder="name@example.com"
        spellCheck={false}
        type="email"
        value={email}
      />
      <Select
        className="w-36"
        label="招待の範囲"
        onChange={setScope}
        options={scopes}
        value={scope}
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

const localTime = (value: string | null | undefined) => {
  if (value === null || value === undefined) {
    return "";
  }

  const date = new Date(value);

  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19);
};

const utcTime = (value: string) =>
  value === "" ? null : new Date(value).toISOString().replace(".000Z", "Z");

const PublicationForm = ({ site }: { readonly site: SiteDetail }) => {
  const save = useSetPublication(site.name);
  const [from, setFrom] = useState(localTime(site.publishFrom));
  const [until, setUntil] = useState(localTime(site.publishUntil));
  const publishFrom = utcTime(from);
  const publishUntil = utcTime(until);

  const invalid =
    publishFrom !== null &&
    publishUntil !== null &&
    publishUntil <= publishFrom;

  const unchanged =
    publishFrom === (site.publishFrom ?? null) &&
    publishUntil === (site.publishUntil ?? null);

  return (
    <Section
      title="公開期間"
      description={`空欄は制限なし。期間外は全パスでオーナーと編集者だけが閲覧できます。日時は ${new Intl.DateTimeFormat().resolvedOptions().timeZone} で指定します。`}
    >
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();

          if (!invalid && !unchanged) {
            save.mutate({ publishFrom, publishUntil });
          }
        }}
      >
        <div className="flex flex-wrap items-end gap-3">
          {(
            [
              ["開始日時", from, setFrom],
              ["終了日時", until, setUntil],
            ] as const
          ).map(([label, value, setValue]) => (
            <div className="min-w-0" key={label}>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor={label}>{label}</label>
                <Button
                  aria-label={`${label}を解除`}
                  disabled={value === "" || save.isPending}
                  onClick={() => setValue("")}
                  size="sm"
                  variant="ghost"
                >
                  解除
                </Button>
              </div>
              <Input
                aria-invalid={invalid}
                disabled={save.isPending}
                id={label}
                max="9999-12-31T23:59:59"
                onChange={(event) => setValue(event.currentTarget.value)}
                step="1"
                type="datetime-local"
                value={value}
              />
            </div>
          ))}
          <Button
            type="submit"
            disabled={invalid || unchanged || save.isPending}
            variant="primary"
          >
            公開期間を保存
          </Button>
        </div>
        {invalid && (
          <p className="text-danger text-xs" role="alert">
            終了日時は開始日時より後にしてください。
          </p>
        )}
      </form>
    </Section>
  );
};

export const AccessTab = ({ site }: { readonly site: SiteDetail }) => {
  const setVisibility = useSetVisibility();
  const visibilityPending = useVisibilityPending(site.name);
  const invitations = site.invitations ?? [];

  return (
    <div className="max-w-3xl space-y-8 p-(--page-px)">
      <Section
        description="パス規則が当たらないファイルに効きます。"
        title="サイト全体の公開範囲"
      >
        <Select
          className="w-64"
          disabled={visibilityPending}
          label="サイト全体の公開範囲"
          onChange={(visibility: Visibility) =>
            setVisibility.mutate({
              previous: site.visibility,
              site: site.name,
              visibility,
            })
          }
          options={VISIBILITY_OPTIONS}
          value={site.visibility}
        />
      </Section>
      <PublicationForm
        key={JSON.stringify([site.name, site.publishFrom, site.publishUntil])}
        site={site}
      />
      <Section
        description="パスごとに公開範囲を上書きします。最長一致の規則が勝ちます。"
        title="パス規則"
      >
        {site.pathRules.length === 0 ? (
          <EmptyState
            className="border-line rounded-lg border border-dashed py-8"
            icon={<FolderIcon />}
            title="パス規則はまだありません"
          >
            例: サイトを非公開にしたまま /docs/ だけを招待した人に見せる。
          </EmptyState>
        ) : (
          <ul className="divide-line border-line divide-y rounded-lg border">
            {site.pathRules.map((rule) => (
              <RuleRow key={rule.pathPrefix} rule={rule} site={site} />
            ))}
          </ul>
        )}
        <NewRuleForm site={site} />
      </Section>
      <Section
        description="サイト単位の招待はすべてのパスに、パス単位の招待はその規則が当たるファイルにだけ効きます。"
        title="招待"
      >
        <NewInvitationForm site={site} />
        {invitations.length === 0 ? (
          <EmptyState
            className="border-line rounded-lg border border-dashed py-8"
            icon={<MailIcon />}
            title="まだ誰も招待していません"
          >
            メールアドレスで招待するか、招待リンクを発行して渡します。
          </EmptyState>
        ) : (
          <ul className="divide-line border-line divide-y rounded-lg border">
            {invitations.map((invite) => (
              <InvitationRow
                invite={invite}
                key={`${invite.path ?? ""}:${invite.email}`}
                site={site.name}
              />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
};
