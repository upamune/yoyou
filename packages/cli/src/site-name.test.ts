import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import {
  checkExistingSiteName,
  checkSiteName,
  deriveSiteName,
  isValidSiteName,
  slugify,
} from "./site-name.ts";

describe(slugify, () => {
  it("小文字にして英数以外をハイフンにまとめる", () => {
    expect(slugify("My Lunch_Vote!")).toBe("my-lunch-vote");
    expect(slugify("--a--b--")).toBe("a-b");
  });

  it("63 文字に切り詰め、末尾のハイフンを落とす", () => {
    const name = slugify(`${"a".repeat(62)}-b`);

    expect(name).toBe("a".repeat(62));
    expect(isValidSiteName(name)).toBeTruthy();
  });
});

describe(deriveSiteName, () => {
  it("フォルダ名をサイト名にする", () => {
    expect(deriveSiteName("/home/me/projects/lunch-vote")).toBe("lunch-vote");
  });

  it("dist や public などの汎用名なら親フォルダの名前を使う", () => {
    expect(deriveSiteName("/home/me/projects/lunch/dist")).toBe("lunch");
    expect(deriveSiteName("/home/me/projects/Team Board/public")).toBe(
      "team-board"
    );
  });

  it("サイト名にできなければ null", () => {
    expect(deriveSiteName("/home/me/ランチ")).toBeNull();
    expect(deriveSiteName("/srv/api")).toBeNull();
    expect(deriveSiteName("/srv/admin")).toBeNull();
  });
});

describe(checkExistingSiteName, () => {
  it("既存のサイトを指すときは予約名も通し、作るとき（checkSiteName）は拒む", async () => {
    await expect(
      Effect.runPromise(checkExistingSiteName("admin"))
    ).resolves.toBe("admin");
    expect(
      Exit.isFailure(await Effect.runPromiseExit(checkSiteName("admin")))
    ).toBeTruthy();
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(checkExistingSiteName("Bad_Name"))
      )
    ).toBeTruthy();
  });
});
