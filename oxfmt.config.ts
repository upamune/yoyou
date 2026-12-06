import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  // .backlog/ は backlog CLI が自前の形式（長い行の折り返し）で書き直すため、
  // 整形対象にすると `backlog task add` などのたびに format:check が崩れる。
  // .deepsec/ も deepsec が書き出す調査結果と scaffold で、ツールの出力のまま残す。
  ignorePatterns: [...ultracite.ignorePatterns, ".backlog/**", ".deepsec/**"],
});
