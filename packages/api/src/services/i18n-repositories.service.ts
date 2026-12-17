import { eq, sql } from 'drizzle-orm';
import { i18nRepositories, newId, organizations, pgCodeOf, type I18nRepository, type PublishMode } from '@git8n/db';
import { auth } from '@/auth';
import { db } from '@/db';
import { withoutEmptySegments } from '@/utils/trailing-slashes';
import {
  ask,
  GithubAppNotConfiguredError,
  GithubError,
  insideRepository,
  repositoriesOf,
} from '@/services/github-app.service';
import { forgetRepository } from '@/utils/cache';
import { manifestPathOf } from '@/services/i18n-catalogue.service';
import { repositoryToken } from '@/services/i18n-repository-token.service';

/**
 * The repositories the editor translates (DB-210).
 *
 * The branch, the path of the locales and the languages belong to the
 * repository, so they live beside it. Adding a language costs a row. A second
 * repository costs an installation and a row, not a second deployment.
 */

/** The languages of a repository, the source told apart from the rest. */
export interface Languages {
  /** The one the others are translated from: the first of the row. */
  source: string;
  targets: string[];
}

export const languagesOf = (repository: I18nRepository): Languages => ({
  source: repository.languages[0],
  targets: repository.languages.slice(1),
});

/** The name the editor shows for a repository: its label, else `<owner>/<name>`. */
export const displayNameOf = (repository: Pick<I18nRepository, 'owner' | 'name' | 'label'>): string =>
  repository.label ?? `${repository.owner}/${repository.name}`;

export const listRepositories = async (): Promise<I18nRepository[]> =>
  db().select().from(i18nRepositories).orderBy(i18nRepositories.owner, i18nRepositories.name);

/**
 * Named a repository that is not one of these, and says which ones are.
 *
 * It covers an identifier that names nothing, and a repository the
 * installation does not reach. The caller is wrong, not the service, so the
 * route answers 400.
 */
export class UnknownRepositoryError extends Error {
  constructor(reason: string) {
    super(reason);

    this.name = 'UnknownRepositoryError';
  }
}

/** Named a language the repository does not hold, and says which ones it does. */
export class UnknownLanguageError extends Error {
  constructor(reason: string) {
    super(reason);

    this.name = 'UnknownLanguageError';
  }
}

/**
 * The repository behind an identifier, or the reason there is none.
 *
 * No repository at all is a setup nobody finished, not a catalogue with no
 * key. Somebody must install the App and say what to translate, so it is a
 * 503. An identifier that names nothing is the caller's mistake, and answers
 * the ones that exist.
 */
export const repositoryOrReason = async (id: string | undefined): Promise<I18nRepository> => {
  const rows = await listRepositories();

  if (rows.length === 0) {
    throw new GithubAppNotConfiguredError(
      'No repository is set up yet. Install the GitHub App on one, then add it with POST /i18n/repositories.',
    );
  }

  const known = rows
    .map((row) => `${row.id} (${row.label ? `${row.label}, ` : ''}${row.owner}/${row.name})`)
    .join(', ');

  if (!id) {
    throw new UnknownRepositoryError(`Name the repository to read, with ?repository=. Known: ${known}`);
  }

  const found = rows.find((row) => row.id === id);

  if (!found) throw new UnknownRepositoryError(`No repository ${id}. Known: ${known}`);

  return found;
};

export interface NewRepository {
  installationId: number;
  owner: string;
  name: string;
  /** Null or absent means `<owner>/<name>`. */
  label?: string | null;
  branch?: string;
  localesPath: string;
  manifestPath?: string;
  /** The source language first. */
  languages: string[];
  publishMode?: PublishMode;
}

/**
 * Refuses a repository that the installation does not reach.
 *
 * The installation gives the right to read, and the caller chooses it.
 * Without this check, an admin writes down any repository beside one of our
 * installations. Every read of it then fails at GitHub with a bare 404.
 */
export const ensureReachable = async (installationId: number, owner: string, name: string): Promise<void> => {
  const reachable = await repositoriesOf(installationId).catch((error: unknown) => {
    // An installation nobody holds is the caller's mistake: GitHub refuses to
    // mint its token. Here alone. The same refusal on GET /i18n/installations
    // is our App failing, and stays a server error.
    if (error instanceof GithubError && [401, 403, 404].includes(error.status)) {
      throw new UnknownRepositoryError(
        `No installation ${installationId} this App can use. Read GET /i18n/installations for the ones that exist.`,
      );
    }

    throw error;
  });

  if (!reachable.some((row) => row.owner === owner && row.name === name)) {
    throw new UnknownRepositoryError(
      `Installation ${installationId} does not reach ${owner}/${name}. It reaches: ${
        reachable.map((row) => `${row.owner}/${row.name}`).join(', ') || 'nothing'
      }`,
    );
  }
};

/** A repository written down, and whether this call wrote it. */
export interface Added {
  repository: I18nRepository;
  /** False when the row was already there. The page then says so, and opens it. */
  created: boolean;
}

/** Whether two folders of one repository are the same, or one holds the other. */
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** The words that name a folder of locales, not the application that holds it. */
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
 * The prefix of the branches of a new row (G8N-119).
 *
 * The first row of a GitHub repository keeps `i18n`, as before. A next row
 * gets `i18n-<name>`, where the name comes from its folder: `apps/web/locales`
 * gives `i18n-web`. `i18n-web/fr` cannot clash with a branch under `i18n/`,
 * because git refuses a ref and a folder of the same name only.
 */
export const branchPrefixFor = (localesPath: string, taken: ReadonlySet<string>): string => {
  if (!taken.has('i18n')) return 'i18n';

  const segments = localesPath.split('/').filter(Boolean);
  const named = [...segments].reverse().find((segment) => !LOCALE_FOLDERS.has(segment.toLowerCase())) ?? 'app';
  const slug =
    named
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'app';

  for (let index = 1; ; index += 1) {
    const prefix = index === 1 ? `i18n-${slug}` : `i18n-${slug}-${index}`;

    if (!taken.has(prefix)) return prefix;
  }
};

/** A folder of locales that another row of the same GitHub repository holds, or that holds it (G8N-119). */
export class OverlappingFolderError extends UnknownRepositoryError {
  constructor(reason: string) {
    super(reason);

    this.name = 'OverlappingFolderError';
  }
}

/**
 * Refuses a folder that is the folder of another row of the same repository,
 * or that holds it, or that it holds.
 *
 * Two rows on one folder would both write its files, each with its own branch.
 */
const refuseAnOverlap = (siblings: readonly I18nRepository[], localesPath: string, manifestPath: string): void => {
  for (const sibling of siblings) {
    if (overlaps(withoutEmptySegments(sibling.localesPath), localesPath)) {
      throw new OverlappingFolderError(
        `${sibling.owner}/${sibling.name} already translates ${sibling.localesPath} in ${sibling.id} (${displayNameOf(sibling)}). ` +
          `A folder cannot be the folder of another row, hold it, or be inside it.`,
      );
    }

    if (withoutEmptySegments(manifestPathOf(sibling)) === manifestPath) {
      throw new OverlappingFolderError(
        `${sibling.id} (${displayNameOf(sibling)}) already uses the manifest ${manifestPath}. Name another one.`,
      );
    }
  }
};

/** The rows of one GitHub repository. GitHub does not count case in a name. */
const rowsOf = async (owner: string, name: string): Promise<I18nRepository[]> =>
  db()
    .select()
    .from(i18nRepositories)
    .where(
      sql`lower(${i18nRepositories.owner}) = ${owner.toLowerCase()} and lower(${i18nRepositories.name}) = ${name.toLowerCase()}`,
    );

/**
 * Writes a repository down, or answers the row that is already there.
 *
 * One GitHub repository holds one row for each folder of locales (G8N-119):
 * each application of a monorepo is translated on its own. Adding the same
 * folder twice is an operator pressing a button again, not an error, and it
 * answers the row that holds it.
 *
 * A new repository gets the organization that holds its members (DB-637).
 * `creatorId` becomes its owner, and no other account is a member.
 */
export const addRepository = async (input: NewRepository, creatorId: string, attempt = 1): Promise<Added> => {
  if (input.languages.length === 0) {
    throw new Error('A repository needs at least its source language.');
  }

  const localesPath = withoutEmptySegments(input.localesPath);
  const manifestPath = input.manifestPath === undefined ? undefined : withoutEmptySegments(input.manifestPath);
  const siblings = await rowsOf(input.owner, input.name);
  const existing = siblings.find((row) => withoutEmptySegments(row.localesPath) === localesPath);

  if (existing) return { repository: existing, created: false };

  refuseAnOverlap(siblings, localesPath, manifestPath ?? `${localesPath}/manifest.json`);

  await ensureReachable(input.installationId, input.owner, input.name);

  const id = newId();
  const organization = await auth().api.createOrganization({
    body: { name: displayNameOf({ ...input, label: input.label ?? null }), slug: id, userId: creatorId },
  });

  try {
    const [created] = await db()
      .insert(i18nRepositories)
      .values({
        id,
        organizationId: organization.id,
        installationId: input.installationId,
        owner: input.owner,
        name: input.name,
        label: input.label ?? null,
        branch: input.branch || 'main',
        localesPath,
        branchPrefix: branchPrefixFor(localesPath, new Set(siblings.map((row) => row.branchPrefix))),
        manifestPath: manifestPath ?? null,
        languages: input.languages,
        publishMode: input.publishMode ?? 'commit',
      })
      .returning();

    return { repository: created, created: true };
  } catch (error) {
    // The plugin cannot delete an organization, so the editor removes the one it made for nothing.
    await db().delete(organizations).where(eq(organizations.id, organization.id));

    // Another call added a row of this repository between the read and the
    // insert: the same folder, or the same prefix. Read the rows again, once.
    if (pgCodeOf(error) === '23505') {
      if (attempt === 1) return addRepository(input, creatorId, 2);

      throw new OverlappingFolderError(
        `Other rows of ${input.owner}/${input.name} were added at the same time. Connect the folder again.`,
      );
    }

    throw error;
  }
};

/** What an admin changes on a connected repository. An absent field keeps its value (DB-609). */
export interface RepositoryChange {
  /** Null gives back `<owner>/<name>`. */
  label?: string | null;
  branch?: string;
  localesPath?: string;
  /** Null gives back `<localesPath>/manifest.json`. */
  manifestPath?: string | null;
  /** The source language first. */
  languages?: string[];
  publishMode?: PublishMode;
  /** Null gives back the default format. */
  proposalCommitTemplate?: string | null;
  publicationCommitTemplate?: string | null;
  pullRequestTitleTemplate?: string | null;
  pullRequestBodyTemplate?: string | null;
}

/** A branch, a folder or a manifest that GitHub does not hold, and the field that names it. */
export class NotOnGithubError extends UnknownRepositoryError {
  readonly field: 'branch' | 'localesPath' | 'manifestPath';

  constructor(field: NotOnGithubError['field'], reason: string) {
    super(reason);

    this.name = 'NotOnGithubError';
    this.field = field;
  }
}

const repositoryPath = (row: Pick<I18nRepository, 'owner' | 'name'>) =>
  `/repos/${insideRepository(row.owner)}/${insideRepository(row.name)}`;

/**
 * Refuses a branch, a folder or a manifest that the repository does not hold.
 *
 * A row that names a path GitHub does not have would read as a catalogue with
 * no key, and every write would fail at GitHub with a bare 404. The check reads
 * the branch the row will hold, so a new branch and an old path are read together.
 */
const ensureOnGithub = async (row: I18nRepository, next: I18nRepository): Promise<void> => {
  const branchMoved = next.branch !== row.branch;
  const branchOrPathMoved = branchMoved || next.localesPath !== row.localesPath;
  const manifestToRead = next.manifestPath && (branchOrPathMoved || next.manifestPath !== row.manifestPath);

  // A change of the mode or of a format reads nothing on GitHub.
  if (!branchOrPathMoved && !manifestToRead) return;

  const token = await repositoryToken(row);
  const repository = repositoryPath(row);
  const ref = `?ref=${encodeURIComponent(next.branch)}`;
  const exists = async (path: string): Promise<unknown> =>
    ask<unknown>(path, token).catch((error: unknown) => {
      if (error instanceof GithubError && error.status === 404) return null;

      throw error;
    });

  if (branchMoved && !(await exists(`${repository}/branches/${insideRepository(next.branch)}`))) {
    throw new NotOnGithubError('branch', `${row.owner}/${row.name} has no branch ${next.branch}.`);
  }

  if (branchOrPathMoved) {
    const folder = await exists(`${repository}/contents/${insideRepository(next.localesPath)}${ref}`);

    if (!Array.isArray(folder)) {
      throw new NotOnGithubError('localesPath', `${next.branch} holds no folder ${next.localesPath}.`);
    }
  }

  if (manifestToRead) {
    const manifest = await exists(`${repository}/contents/${insideRepository(next.manifestPath!)}${ref}`);

    if (!manifest || Array.isArray(manifest)) {
      throw new NotOnGithubError('manifestPath', `${next.branch} holds no file ${next.manifestPath}.`);
    }
  }
};

/**
 * Changes a connected repository (DB-606, DB-609).
 *
 * A change of the branch or of a path is read on GitHub before it is written.
 * The catalogue and the progress held for the repository are then dropped,
 * because they were read from the old place.
 */
export const updateRepository = async (id: string, change: RepositoryChange): Promise<I18nRepository> => {
  const [row] = await db().select().from(i18nRepositories).where(eq(i18nRepositories.id, id)).limit(1);

  if (!row) throw new UnknownRepositoryError(`No repository ${id}.`);

  const set: Partial<I18nRepository> = {
    ...change,
    ...(change.localesPath === undefined ? {} : { localesPath: withoutEmptySegments(change.localesPath) }),
    ...(typeof change.manifestPath === 'string' ? { manifestPath: withoutEmptySegments(change.manifestPath) } : {}),
  };
  const next = { ...row, ...set };

  if (next.localesPath !== row.localesPath || next.manifestPath !== row.manifestPath) {
    const siblings = (await rowsOf(row.owner, row.name)).filter((sibling) => sibling.id !== row.id);

    refuseAnOverlap(siblings, next.localesPath, manifestPathOf(next));
  }

  await ensureOnGithub(row, next);

  const changed = await db()
    .transaction(async (tx) => {
      const [updated] = await tx.update(i18nRepositories).set(set).where(eq(i18nRepositories.id, id)).returning();

      if (change.label !== undefined) {
        await tx
          .update(organizations)
          .set({ name: displayNameOf(updated) })
          .where(eq(organizations.id, updated.organizationId));
      }

      return updated;
    })
    .catch((error: unknown) => {
      // Another call took the folder between the check of the siblings and the update.
      if (pgCodeOf(error) === '23505') {
        throw new OverlappingFolderError(
          `Another row of ${row.owner}/${row.name} took ${next.localesPath} at the same time. Choose another folder.`,
        );
      }

      throw error;
    });

  forgetRepository(id);

  return changed;
};
