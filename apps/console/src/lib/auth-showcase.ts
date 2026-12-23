/**
 * What the sign-in picture's Agent does (spec 45.1): four requests played one after another, each
 * typed into the message box, worked through step by step and answered, as the real chat shows
 * them. Every step is one of the Agent's own tools, with the labels it shows while it runs and
 * when it is done (apps/control/src/agent/catalog; test/auth-showcase.test.ts holds them to it),
 * and every answer says only what those tools do.
 */

export interface ShowcaseStep {
  /** The tool's label while it runs, like "Deploying". */
  running: string;
  /** The tool's label once done, like "Started deploy". */
  done: string;
  /** What it worked on, shown after the label. */
  target: string;
  /** How long the picture shows it running. */
  ms: number;
}

export interface ShowcaseScene {
  /** What the person types. */
  ask: string;
  /** The session's name in the list. */
  title: string;
  steps: ShowcaseStep[];
  /** How long the turn says it took, in seconds ("Worked for 1m 12s"). */
  workedSeconds: number;
  /** The answer, with **bold** and `code` the way the chat's Markdown draws them. */
  answer: string;
  /** The suggested follow-ups under the answer. */
  suggestions: string[];
}

export const SHOWCASE_SCENES: ShowcaseScene[] = [
  {
    ask: "Deploy acme/storefront from GitHub",
    title: "Deploying acme/storefront",
    steps: [
      { running: "Listing Git providers", done: "Listed Git providers", target: "GitHub", ms: 700 },
      {
        running: "Inspecting repository",
        done: "Inspected repository",
        target: "acme/storefront",
        ms: 900,
      },
      { running: "Creating project", done: "Created project", target: "Storefront", ms: 700 },
      { running: "Creating app", done: "Created app", target: "web", ms: 800 },
      { running: "Deploying", done: "Started deploy", target: "web", ms: 900 },
      { running: "Following deployment", done: "Followed deployment", target: "web", ms: 1700 },
      { running: "Adding domain", done: "Added domain", target: "shop.acme.com", ms: 900 },
    ],
    workedSeconds: 72,
    answer:
      "**web** is live at **shop.acme.com**, with HTTPS from Let's Encrypt. Want previews too? Each pull request would get its own deploy at its own address.",
    suggestions: ["Turn on previews", "Show the logs of web"],
  },
  {
    ask: "Why did my last deployment fail?",
    title: "Fixing the failed deploy",
    steps: [
      { running: "Listing deployments", done: "Listed deployments", target: "web", ms: 700 },
      { running: "Reading deploy log", done: "Read deploy log", target: "web", ms: 900 },
      { running: "Analyzing logs", done: "Analyzed logs", target: "web", ms: 1300 },
      { running: "Changing build", done: "Changed build", target: "web", ms: 800 },
      { running: "Deploying", done: "Started deploy", target: "web", ms: 900 },
      { running: "Following deployment", done: "Followed deployment", target: "web", ms: 1600 },
    ],
    workedSeconds: 48,
    answer:
      "The start command ran `npm run serve`, which isn't in package.json. I changed it to `npm start` and deployed again, and **web** is live.",
    suggestions: ["Show the new deploy log", "Roll back web"],
  },
  {
    ask: "Set up my new server at 203.0.113.24, user root",
    title: "Setting up prod-2",
    steps: [
      { running: "Listing SSH keys", done: "Listed SSH keys", target: "2 keys", ms: 700 },
      { running: "Adding server", done: "Added server", target: "prod-2", ms: 800 },
      { running: "Validating server", done: "Validated server", target: "prod-2", ms: 1000 },
      { running: "Setting up server", done: "Set up the server", target: "prod-2", ms: 2000 },
      { running: "Auditing server", done: "Audited server", target: "prod-2", ms: 1100 },
    ],
    workedSeconds: 221,
    answer:
      "**prod-2** is ready for deployments, and its security audit found nothing to fix. Apps you deploy there get their addresses straight away.",
    suggestions: ["Deploy web to prod-2", "Show the audit"],
  },
  {
    ask: "Add a Postgres database to Storefront",
    title: "Adding Postgres to Storefront",
    steps: [
      { running: "Reading project", done: "Read project", target: "Storefront", ms: 700 },
      { running: "Creating database", done: "Created database", target: "postgres", ms: 1000 },
      { running: "Deploying", done: "Started deploy", target: "postgres", ms: 800 },
      {
        running: "Following deployment",
        done: "Followed deployment",
        target: "postgres",
        ms: 1300,
      },
    ],
    workedSeconds: 22,
    answer:
      "**postgres** is running in Storefront with its own data volume. Its connection URL is on the database's page, ready to add to web as `DATABASE_URL`.",
    suggestions: ["Add DATABASE_URL to web", "Back up postgres every night"],
  },
];

/** Earlier sessions under the ones the picture plays, with times as the list writes them. */
export const SHOWCASE_EARLIER_SESSIONS = [
  { title: "Moving docs to its own domain", time: "1d" },
  { title: "Disk space on prod-1", time: "3d" },
  { title: "Nightly cache clear", time: "5d" },
  { title: "Upgrading Postgres to 17", time: "1w" },
];

export interface AnswerWord {
  text: string;
  bold: boolean;
  code: boolean;
}

/**
 * An answer as words, each with the space after it, so the picture can show them one at a time
 * where they will sit (no reflow as they arrive): **bold** and `code` spans keep their marks.
 */
export function answerWords(answer: string): AnswerWord[] {
  const words: AnswerWord[] = [];
  for (const part of answer.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    if (!part) continue;
    if (part.startsWith("`")) {
      words.push({ text: part.slice(1, -1), bold: false, code: true });
      continue;
    }
    const bold = part.startsWith("**");
    const text = bold ? part.slice(2, -2) : part;
    for (const word of text.match(/\s*\S+\s*/g) ?? [])
      words.push({ text: word, bold, code: false });
  }
  return words;
}
