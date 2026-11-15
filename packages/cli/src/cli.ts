export const usage = `yoyou - フォルダを投げると URL が返る、Cloudflare 上の小さなホスティング基盤

Usage:
  yoyou deploy [dir]   フォルダをデプロイしてサイトの URL を表示する
  yoyou init           プロジェクトに yoyou のスキル / MCP 定義を配置する
  yoyou --help         このヘルプを表示する
  yoyou --version      バージョンを表示する
`;

export type Command = "deploy" | "help" | "init" | "unknown" | "version";

export const parseCommand = (argv: readonly string[]): Command => {
  const [first] = argv;

  switch (first) {
    case "deploy": {
      return "deploy";
    }

    case "init": {
      return "init";
    }

    case "--help":
    case "-h":
    case undefined: {
      return "help";
    }

    case "--version":
    case "-v": {
      return "version";
    }

    default: {
      return "unknown";
    }
  }
};

export const main = (argv: readonly string[]): number => {
  const command = parseCommand(argv);

  switch (command) {
    case "help": {
      process.stdout.write(usage);

      return 0;
    }

    case "version": {
      process.stdout.write("0.1.0\n");

      return 0;
    }

    case "deploy":
    case "init": {
      process.stdout.write(
        `${command} はまだ骨組みです。SPEC の CLI 節に従って実装します。\n`
      );

      return 0;
    }

    case "unknown": {
      process.stderr.write(`不明なコマンドです。\n\n${usage}`);

      return 1;
    }

    default: {
      return 1;
    }
  }
};

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
