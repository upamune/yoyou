import { describe, expect, it } from "vitest";

import { previewInvite } from "./access-preview.ts";
import type { PathRule } from "./api/schema.ts";

const rule = (
  pathPrefix: string,
  visibility: PathRule["visibility"]
): PathRule => ({
  createdAt: "2026-11-01T00:00:00.000Z",
  pathPrefix,
  visibility,
});

const viewable = (preview: ReturnType<typeof previewInvite>) =>
  Object.fromEntries(preview.areas.map((area) => [area.path, area.canView]));

const capability = (preview: ReturnType<typeof previewInvite>, key: string) =>
  preview.capabilities.find((item) => item.key === key)?.allowed;

const platformFor = (
  visibility: "public" | "invited" | "private",
  path: string | null,
  role: "viewer" | "editor"
) =>
  previewInvite(visibility, [], { path, role }).capabilities.find(
    (item) => item.key === "platform"
  )?.allowed;

describe(previewInvite, () => {
  // docs/API.md の例: サイトを private、/docs/ を invited、その下の /docs/secret/ を private。
  const rules = [rule("/docs/", "invited"), rule("/docs/secret/", "private")];

  it("/docs/ の viewer は /docs/ 以下の invited だけを見られる", () => {
    const preview = previewInvite("private", rules, {
      path: "/docs/",
      role: "viewer",
    });

    expect(viewable(preview)).toStrictEqual({
      "/": false,
      "/docs/": true,
      "/docs/secret/": false,
    });
  });

  it("/docs/ の editor は配下の private も見られる", () => {
    const preview = previewInvite("private", rules, {
      path: "/docs/",
      role: "editor",
    });

    expect(viewable(preview)).toStrictEqual({
      "/": false,
      "/docs/": true,
      "/docs/secret/": true,
    });
  });

  it("パス単位の招待はデプロイもプラットフォーム API も効かない", () => {
    const preview = previewInvite("private", rules, {
      path: "/docs/",
      role: "editor",
    });

    expect(capability(preview, "deploy")).toBeFalsy();
    expect(capability(preview, "platform")).toBeFalsy();
  });

  it("サイト全体の viewer は private を見られず、editor はデプロイまでできる", () => {
    const viewer = previewInvite("invited", rules, {
      path: null,
      role: "viewer",
    });

    const editor = previewInvite("invited", rules, {
      path: null,
      role: "editor",
    });

    expect(viewable(viewer)).toStrictEqual({
      "/": true,
      "/docs/": true,
      "/docs/secret/": false,
    });
    expect(capability(viewer, "deploy")).toBeFalsy();
    expect(capability(editor, "deploy")).toBeTruthy();
    expect(capability(editor, "platform")).toBeTruthy();
  });

  it("public の区画は招待の対象外でも見られ、共有設定は誰も変えられない", () => {
    const preview = previewInvite("public", [rule("/members/", "invited")], {
      path: "/members/",
      role: "viewer",
    });

    expect(preview.areas.find((area) => area.path === "/")).toMatchObject({
      canView: true,
      covered: false,
    });
    expect(capability(preview, "share")).toBeFalsy();
  });

  it("プラットフォーム API はサイト全体の公開範囲とサイト単位のロールで決まる", () => {
    expect(platformFor("private", null, "viewer")).toBeFalsy();
    expect(platformFor("private", null, "editor")).toBeTruthy();
    expect(platformFor("invited", null, "viewer")).toBeTruthy();
    expect(platformFor("invited", "/docs/", "editor")).toBeFalsy();
    expect(platformFor("public", "/docs/", "viewer")).toBeTruthy();
  });
});
