import type { I18nRepository } from '@git8n/db';
import { ask, GithubError, insideRepository } from '@/services/github-app.service';
import { fileTextOf, pathsOf } from '@/services/i18n-catalogue.service';
import { languagesOf } from '@/services/i18n-repositories.service';
import { createLimit } from '@/utils/limit';

/**
 * The translations to read again, because their source changed (DB-607).
 *
 * **The state is computed from git, and no table holds it.** The base branch
 * says when a source text changed, when a translation changed, and when a
 * reviewer kept a translation as it is. The last of these three events for a
 * key decides:
 *
 * - a source change, after the last translation of the key: « à revoir »;
 * - a change of the translation, or a `Reviewed:` trailer: up to date.
 *
 * **Only the history since the repository was connected counts.** Before that
 * date, nothing here wrote the files, and a source that drifted years ago
 * would flood every language with keys nobody can date.
 *
 * The read is bounded: `HISTORY_LIMIT` commits of the base branch, newest
 * first. An event older than that is ignored, as an event before the
 * connection is.
 */

/** The commits of the base branch that one read walks at most. */
export const HISTORY_LIMIT = 300;

/**
 * How many commits the API reads from GitHub at once, for all the repositories.
 *
 * One by one, the 100 commits of a repository took almost two minutes (G8N-124).
 * All at once, they would reach the secondary rate limit of GitHub.
 */
const COMMITS_AT_ONCE = 8;

/** How many commits the API keeps in each map below, the least recently read first out. */
const COMMIT_LIMIT = 5000;

/** The trailer that keeps a translation as it is, after its source changed. */
export const REVIEWED = 'Reviewed';

/** One line of the trailer, as `reviewedLine` writes it and `reviewedKeysOf` reads it. */
export const reviewedLine = (language: string, row: { file: string; key: string }): string =>
  `${REVIEWED}: ${language} ${row.file}:${row.key}`;

/** The keys a message keeps as they are, in one language. */
export const reviewedKeysOf = (message: string, language: string): string[] =>
  [...message.matchAll(new RegExp(`^${REVIEWED}: (\\S+) ([^:\\s]+):(\\S+)$`, 'gm'))]
    .filter((match) => match[1] === language)
    .map((match) => `${match[2]}\n${match[3]}`);

/** A key to read again: the source it was translated from, and the source now. */
export interface Review {
  /** The source text before the first change that the translation has not followed. */
  was: string;
}

interface ListedCommit {
  sha: string;
  commit: { message: string };
  parents: Array<{ sha: string }>;
}

const repo = (repository: I18nRepository) => `/repos/${insideRepository(repository.owner, repository.name)}`;

/** The commits of `ref` since the connection, newest first, at most `HISTORY_LIMIT`. */
const commitsOf = async (
  repository: I18nRepository,
  token: string,
  ref: string,
  path?: string,
): Promise<ListedCommit[]> => {
  const rows: ListedCommit[] = [];
  const since = repository.createdAt.toISOString();

  for (let page = 1; rows.length < HISTORY_LIMIT; page += 1) {
    const query = new URLSearchParams({ sha: ref, since, per_page: '100', page: String(page) });

    if (path) query.set('path', path);

    const answer = await ask<ListedCommit[]>(`${repo(repository)}/commits?${query}`, token);

    rows.push(...answer);

    if (answer.length < 100) break;
  }

  return rows.slice(0, HISTORY_LIMIT);
};

const inTurn = createLimit(COMMITS_AT_ONCE);

/**
 * What each commit changed (G8N-124).
 *
 * A commit never changes, so an entry is never out of date. A push drops the
 * catalogues of a repository, but it must not drop these entries.
 */
const paths = new Map<string, Promise<string[]>>();
const changes = new Map<string, Promise<Change[]>>();

/** Empties what is held of the commits. The tests call it; nothing else needs it. */
export const clearReviewedCommits = (): void => {
  paths.clear();
  changes.clear();
};

/**
 * The name of a commit in the maps above.
 *
 * It holds the name of the repository: after a rename, a caller must not wait
 * for a read that started with the old name and can fail.
 */
const keyOfCommit = ({ id, owner, name, localesPath }: I18nRepository, sha: string): string =>
  `${id}:${owner}/${name}:${localesPath}:${sha}`;

/** The held answer for `key`, or the one of `read`. A failed read is not held. */
const remembered = <T>(held: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
  const answer = held.get(key) ?? read();

  held.delete(key);
  held.set(key, answer);
  if (held.size > COMMIT_LIMIT) held.delete(held.keys().next().value!);

  answer.catch(() => {
    if (held.get(key) === answer) held.delete(key);
  });

  return answer;
};

/** The paths a commit changed under the locales, in every language. */
const localePathsOf = (repository: I18nRepository, token: string, sha: string): Promise<string[]> =>
  remembered(paths, keyOfCommit(repository, sha), async () => {
    const answer = await ask<{ files?: Array<{ filename: string }> }>(
      `${repo(repository)}/commits/${insideRepository(sha)}`,
      token,
    );

    return (answer.files ?? [])
      .map((file) => file.filename)
      .filter((name) => name.startsWith(`${repository.localesPath}/`));
  });

/** The locale files a commit changed in one language, by file name without the extension. */
const filesChangedIn = async (
  repository: I18nRepository,
  token: string,
  sha: string,
  language: string,
): Promise<string[]> => {
  const prefix = `${repository.localesPath}/${language}/`;

  return (await localePathsOf(repository, token, sha))
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json') && !name.slice(prefix.length).includes('/'))
    .map((name) => name.slice(prefix.length, -'.json'.length));
};

/** The string values of a file at a revision, or none when the file is not there. */
const valuesAt = async (
  repository: I18nRepository,
  token: string,
  language: string,
  file: string,
  ref: string | undefined,
): Promise<Map<string, string>> => {
  if (!ref) return new Map();

  try {
    const content = JSON.parse(await fileTextOf(repository, token, language, file, ref)) as unknown;

    return new Map(pathsOf(content).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return new Map();

    throw error;
  }
};

/** A key that changed in one commit, with the value it had before. */
interface Change {
  id: string;
  before: string | undefined;
}

/** The keys one commit changed in one language, read from GitHub. */
const readChanges = async (
  repository: I18nRepository,
  token: string,
  commit: ListedCommit,
  language: string,
): Promise<Change[]> => {
  const parent = commit.parents[0]?.sha;
  const changes: Change[] = [];

  for (const file of await filesChangedIn(repository, token, commit.sha, language)) {
    const [after, before] = await Promise.all([
      valuesAt(repository, token, language, file, commit.sha),
      valuesAt(repository, token, language, file, parent),
    ]);

    for (const [key, value] of after) {
      if (before.get(key) !== value) changes.push({ id: `${file}\n${key}`, before: before.get(key) });
    }
  }

  return changes;
};

/** The keys one commit changed in one language. */
const changesOf = (
  repository: I18nRepository,
  token: string,
  commit: ListedCommit,
  language: string,
): Promise<Change[]> =>
  remembered(changes, `${keyOfCommit(repository, commit.sha)}:${language}`, () =>
    inTurn(() => readChanges(repository, token, commit, language)),
  );

/**
 * The keys of one target language to read again, at the head `ref` of the base branch.
 *
 * The keys are `<file>\n<key>`, as the editor names a row.
 */
export const reviewsOf = async (
  repository: I18nRepository,
  token: string,
  ref: string,
  language: string,
): Promise<Map<string, Review>> => {
  const { source } = languagesOf(repository);
  const reviews = new Map<string, Review>();

  if (language === source) return reviews;

  const sourceCommits = await commitsOf(repository, token, ref, `${repository.localesPath}/${source}`);

  // The common case: no source text changed since the connection, so there is
  // nothing to read again, and the rest of the history is not read.
  if (sourceCommits.length === 0) return reviews;

  const [history, targetCommits] = await Promise.all([
    commitsOf(repository, token, ref),
    commitsOf(repository, token, ref, `${repository.localesPath}/${language}`),
  ]);
  const targetShas = new Set(targetCommits.map((commit) => commit.sha));
  const sourceShas = new Set(sourceCommits.map((commit) => commit.sha));
  const events = await Promise.all(
    history.map(async (commit) => {
      const [ofSource, ofTarget] = await Promise.all([
        sourceShas.has(commit.sha) ? changesOf(repository, token, commit, source) : [],
        targetShas.has(commit.sha) ? changesOf(repository, token, commit, language) : [],
      ]);

      return { commit, ofSource, ofTarget };
    }),
  );

  // The place of a commit in the history is its clock. A date would tie a
  // source change and its translation made in one commit.
  // Oldest first, so the last event of a key is the one that stays.
  for (const { commit, ofSource, ofTarget } of events.reverse()) {
    // The first change since the translation is the text it answers. A later
    // change keeps that text, not the one in between.
    for (const change of ofSource) {
      if (!reviews.has(change.id)) reviews.set(change.id, { was: change.before ?? '' });
    }

    // A translation changed in the same commit as its source follows it.
    for (const change of ofTarget) reviews.delete(change.id);

    for (const id of reviewedKeysOf(commit.commit.message, language)) reviews.delete(id);
  }

  return reviews;
};
