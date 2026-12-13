import { LOGIN_PATH } from "./path.ts";
import { THINKING_FOX } from "./thinking-fox.ts";

interface AccessPage {
  readonly status: number;
  readonly title: string;
  readonly detail: string;
  readonly loginNext?: URL | null;
}

/** 見出しと説明は固定文言のみ。サイトのファイルや外部ホストを読まずに表示する。 */
export const accessPage = ({
  status,
  title,
  detail,
  loginNext,
}: AccessPage): string => {
  const login = loginNext
    ? `<a href="${LOGIN_PATH}?next=${encodeURIComponent(loginNext.pathname + loginNext.search)}">ログインして開く<span aria-hidden="true">→</span></a>`
    : "";

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${status} — ${title} | yoyou</title>
  <link rel="icon" href="data:,">
  <style>
    body {
      margin: 0;
      background: #000;
      color: white;
      font-family: system-ui, "Hiragino Sans", "Noto Sans JP", sans-serif;
    }
    main {
      box-sizing: border-box;
      position: relative;
      display: grid;
      place-content: center;
      justify-items: center;
      text-align: center;
      margin: auto;
      max-width: min(76rem, 95%);
      min-height: 100svh;
      padding: 2.5rem 1rem;
      border-inline: 1px solid #262626;
      background: radial-gradient(ellipse 68% 54% at 50% 0%, #181818, transparent);
    }
    main::before {
      content: "";
      position: absolute;
      inset: 0;
      pointer-events: none;
      background:
        linear-gradient(#ffffff10 1px, transparent 1px) center top / 64px 64px,
        linear-gradient(90deg, #ffffff10 1px, transparent 1px) center top / 64px 64px;
      mask-image: radial-gradient(ellipse 80% 70% at 50% 15%, black, transparent);
    }
    img {
      width: clamp(8rem, min(38vw, 22svh), 12.25rem);
      height: auto;
      transform: rotate(-3deg);
      filter: drop-shadow(0 12px 24px #0009);
    }
    strong {
      margin-top: 1.25rem;
      font-size: clamp(4.25rem, 11vw, 7rem);
      line-height: 1;
      letter-spacing: -.025em;
    }
    h1, p {
      text-wrap: balance;
      word-break: auto-phrase;
    }
    h1 {
      margin: 1rem 0 0;
      max-width: 18em;
      font-size: clamp(1.5rem, 3vw, 2.25rem);
      letter-spacing: -.035em;
      line-height: 1.35;
    }
    p {
      margin: .875rem 0 0;
      color: #c8c8c8;
      line-height: 1.75;
    }
    a {
      display: inline-flex;
      align-items: center;
      gap: .625rem;
      margin-top: 1.75rem;
      padding: .875rem 1.5rem;
      border-radius: 6px;
      background: white;
      color: black;
      font-weight: 600;
      line-height: 1.25;
      text-decoration: none;
    }
    a:hover { background: #e5e5e5; }
    a:focus-visible { outline: 2px solid white; outline-offset: 4px; }
    @media (max-height: 32rem) {
      main { padding-block: 1rem; }
      img { width: 5rem; }
      strong { font-size: 3rem; }
      h1 { font-size: 1.375rem; }
      strong, h1, p, a { margin-top: .625rem; }
    }
  </style>
</head>
<body>
  <main>
    <img src="${THINKING_FOX}" width="257" height="325" alt="考え中の yoyou マスコット">
    <strong>${status}</strong>
    <h1>${title}</h1>
    <p>${detail}</p>
    ${login}
  </main>
</body>
</html>`;
};
