import type { PublishMode, Repository } from '@git8n/mcp/api';

/**
 * The rules of the flow that connects a repository (DB-581), with no React,
 * so a test reads them directly.
 */

/** The address GitHub sends the browser back to after an installation. */
export const SETUP_PATH = '/setup';

/** What GitHub put in the address of the return: `?installation_id=…&setup_action=install`. */
export interface SetupReturn {
  installationId: number | null;
  action: 'install' | 'update' | 'request' | null;
}

export const setupReturnOf = (search: string): SetupReturn => {
  const params = new URLSearchParams(search);
  const id = Number(params.get('installation_id'));
  const action = params.get('setup_action');

  return {
    installationId: Number.isInteger(id) && id > 0 ? id : null,
    action: action === 'install' || action === 'update' || action === 'request' ? action : null,
  };
};

/** A row of the editor that translates one folder of a repository. */
export type ConnectedFolder = Pick<Repository, 'id' | 'localesPath' | 'label'>;

/** One repository that an installation reaches, and the rows of the editor that translate it. */
export interface RepositoryChoice {
  installationId: number;
  account: string;
  owner: string;
  name: string;
  private: boolean;
  /** The last push to the repository (DB-653). The list comes sorted by it. */
  pushedAt?: string | null;
  /**
   * The rows of the editor on this repository, one for each folder of locales.
   * A monorepo can hold several (G8N-119), so a connected repository can still
   * take another folder.
   */
  connected: ConnectedFolder[];
}

/** The key of a repository in the picker: `owner/name`, which GitHub compares whatever its case. */
const AGO = new Intl.RelativeTimeFormat('fr', { numeric: 'auto' });

const STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

/** How long ago the last push was, as « il y a 3 jours », or null for a repository with no date. */
export const pushedAgo = (pushedAt: string | null | undefined, now: number): string | null => {
  if (!pushedAt) return null;

  const seconds = (Date.parse(pushedAt) - now) / 1000;
  const step = STEPS.find(([, size]) => Math.abs(seconds) >= size);

  return step ? AGO.format(Math.round(seconds / step[1]), step[0]) : 'à l’instant';
};

export const keyOf = (repository: Pick<RepositoryChoice, 'owner' | 'name'>): string =>
  `${repository.owner}/${repository.name}`.toLowerCase();

/**
 * The rows of a page, and of the pages loaded before it, each once.
 *
 * A repository installed while the admin scrolls moves the rows of the next
 * pages by one. A row can then come twice, and a list box refuses two items
 * with one key.
 */
export const withPage = (
  before: readonly RepositoryChoice[],
  page: readonly Omit<RepositoryChoice, 'connected'>[],
  connected: readonly Pick<Repository, 'id' | 'owner' | 'name' | 'localesPath' | 'label'>[],
): RepositoryChoice[] => {
  const rowsOf = new Map<string, ConnectedFolder[]>();

  for (const { id, localesPath, label, ...row } of connected) {
    rowsOf.set(keyOf(row), [...(rowsOf.get(keyOf(row)) ?? []), { id, localesPath, label }]);
  }

  const seen = new Set(before.map(keyOf));
  const added = page
    .filter((row) => !seen.has(keyOf(row)) && seen.add(keyOf(row)))
    .map((row) => ({ ...row, connected: rowsOf.get(keyOf(row)) ?? [] }));

  return [...before, ...added];
};

/** How long the picker waits after the last key before it asks the API. */
export const SEARCH_DELAY_MS = 250;

/** How many repositories one page of the picker holds. */
export const PICKER_PAGE = 30;

/** `fr, en  pt-BR` → `['fr', 'en', 'pt-BR']`, each once, in the order typed. */
export const languagesOf = (text: string): string[] => [
  ...new Set(
    text
      .split(/[\s,;]+/)
      .map((part) => part.trim())
      .filter(Boolean),
  ),
];

/** The longest name the API takes. */
export const LABEL_MAX = 100;

/** The fields of the form, as typed. */
export interface ConnectForm {
  /** The name the editor shows. Empty: `<owner>/<name>`. */
  label: string;
  branch: string;
  localesPath: string;
  manifestPath: string;
  languages: string;
}

export type ConnectField = keyof ConnectForm;

const climbs = (value: string) => value.split('/').some((segment) => segment === '.' || segment === '..');

/** The same rule as the API, so the form says it before the request does. */
const LANGUAGE = /^[A-Za-z0-9_-]+$/;

/**
 * What is wrong with each field, in the words the form shows under it.
 * An empty object means the form can be sent.
 */
export const problemsOf = (form: ConnectForm): Partial<Record<ConnectField, string>> => {
  const problems: Partial<Record<ConnectField, string>> = {};
  const languages = languagesOf(form.languages);

  if (form.label.trim().length > LABEL_MAX) problems.label = `Un nom tient en ${LABEL_MAX} caractères au plus.`;

  if (form.branch.trim() === '') problems.branch = "Indiquez la branche que l'éditeur lit et écrit.";
  else if (climbs(form.branch.trim())) problems.branch = 'Une branche ne contient ni « . » ni « .. » entre deux « / ».';

  if (form.localesPath.trim() === '') problems.localesPath = 'Indiquez le dossier qui contient un dossier par langue.';
  else if (climbs(form.localesPath.trim())) problems.localesPath = 'Le chemin ne peut pas sortir du dépôt.';

  const manifest = form.manifestPath.trim();

  if (manifest !== '' && !manifest.endsWith('.json')) problems.manifestPath = 'Le manifeste est un fichier .json.';
  else if (manifest !== '' && climbs(manifest)) problems.manifestPath = 'Le chemin ne peut pas sortir du dépôt.';

  if (languages.length === 0) problems.languages = 'Indiquez au moins la langue source.';
  else if (languages.some((language) => !LANGUAGE.test(language))) {
    problems.languages = 'Une langue est un code comme fr ou pt-BR, séparé des autres par une virgule.';
  }

  return problems;
};

/** The folder names that say « locales », not which application holds them. */
const LOCALE_FOLDERS = new Set([
  'locales',
  'locale',
  'i18n',
  'lang',
  'langs',
  'translations',
  'messages',
  'src',
  'public',
]);

/**
 * The name to offer for a folder of a monorepo (G8N-120): `shop — admin` for
 * `apps/admin/locales`. Null for a repository with one folder of locales, which
 * keeps `<owner>/<name>`.
 */
export const suggestedLabelOf = (
  choice: Pick<RepositoryChoice, 'name' | 'connected'>,
  localesPath: string,
  folders: number,
): string | null => {
  if (folders < 2 && choice.connected.length === 0) return null;

  const application = localesPath
    .split('/')
    .filter(Boolean)
    .reverse()
    .find((segment) => !LOCALE_FOLDERS.has(segment.toLowerCase()));

  return application ? `${choice.name} — ${application}` : null;
};

/** The row that already translates this folder, if one does: connecting it again opens that row. */
export const connectedFolderOf = (choice: RepositoryChoice, localesPath: string): ConnectedFolder | null =>
  choice.connected.find((row) => row.localesPath === localesPath.trim().replace(/\/+$/, '')) ?? null;

/** The body of `POST /i18n/repositories`. A manifest left empty is the one beside the languages. */
export const bodyOf = (choice: RepositoryChoice, form: ConnectForm, publishMode: PublishMode = 'commit') => {
  const manifestPath = form.manifestPath.trim();
  const label = form.label.trim();

  return {
    installationId: choice.installationId,
    owner: choice.owner,
    name: choice.name,
    ...(label === '' ? {} : { label }),
    branch: form.branch.trim(),
    localesPath: form.localesPath.trim().replace(/\/+$/, ''),
    ...(manifestPath === '' ? {} : { manifestPath }),
    languages: languagesOf(form.languages),
    publishMode,
  };
};
