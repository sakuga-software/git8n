import { and, eq, sql } from 'drizzle-orm';
import { i18nRepositories, pgCodeOf, type I18nRepository } from '@git8n/db';
import { db } from '@/db';
import {
  ask,
  GithubError,
  insideRepository,
  installationToken,
  repositoriesOf,
  type TokenScope,
} from '@/services/github-app.service';
import { logger } from '@/utils/logger';

/** The installation does not reach the repository of a row, under its name or under a new one. */
export class UnreachableRepositoryError extends Error {
  constructor(reason: string, cause: unknown) {
    super(reason, { cause });

    this.name = 'UnreachableRepositoryError';
  }
}

interface RepositoryName {
  owner: string;
  name: string;
}

const sameName = (a: RepositoryName, b: RepositoryName): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();

/**
 * The name that GitHub gives now to a repository that the installation does
 * not reach under its old name. Null if the old name is still the good one.
 */
const newNameOf = async (repository: I18nRepository, refusal: GithubError): Promise<RepositoryName | null> => {
  const reachable = await repositoriesOf(repository.installationId);

  if (reachable.some((row) => sameName(row, repository))) return null;

  const unreachable = () =>
    new UnreachableRepositoryError(
      `The GitHub App does not reach ${repository.owner}/${repository.name}. ` +
        `An owner of installation ${repository.installationId} must give it access to the repository, in the settings of the installation on GitHub.`,
      refusal,
    );

  // The token cannot name the repository: GitHub refuses the old name. `metadata` is the least that reads its name.
  const token = await installationToken(repository.installationId, { permissions: { metadata: 'read' } });
  // GitHub redirects the old name of a repository to the repository, and `fetch` follows.
  const found = await ask<{ name: string; owner: { login: string } }>(
    `/repos/${insideRepository(repository.owner, repository.name)}`,
    token,
  ).catch((error: unknown) => {
    if (error instanceof GithubError && [403, 404].includes(error.status)) throw unreachable();

    throw error;
  });
  const current = reachable.find((row) => sameName(row, { owner: found.owner.login, name: found.name }));

  if (!current) throw unreachable();

  return { owner: current.owner, name: current.name };
};

/** The name in the database, if another call renamed the row after `repository` was read. */
const alreadyRenamed = async (repository: I18nRepository): Promise<RepositoryName | null> => {
  const [row] = await db()
    .select({ owner: i18nRepositories.owner, name: i18nRepositories.name })
    .from(i18nRepositories)
    .where(eq(i18nRepositories.id, repository.id))
    .limit(1);

  return row && !sameName(row, repository) ? row : null;
};

/** Writes the new name on every row of the repository: a monorepo has one row for each folder. */
const rename = async (repository: I18nRepository, to: RepositoryName): Promise<void> => {
  try {
    await db()
      .update(i18nRepositories)
      .set(to)
      .where(
        and(
          eq(i18nRepositories.installationId, repository.installationId),
          sql`lower(${i18nRepositories.owner}) = ${repository.owner.toLowerCase()}`,
          sql`lower(${i18nRepositories.name}) = ${repository.name.toLowerCase()}`,
        ),
      );
  } catch (error) {
    if (pgCodeOf(error) !== '23505') throw error;

    throw new UnreachableRepositoryError(
      `${repository.owner}/${repository.name} is now ${to.owner}/${to.name} on GitHub, and that name is already connected. Remove one of the two.`,
      error,
    );
  }

  logger.info(`${repository.owner}/${repository.name} is now ${to.owner}/${to.name} on GitHub. Its rows are renamed.`);
};

/**
 * A token for the repository of a row, also after a rename on GitHub (G8N-123).
 *
 * Every read and write of a connected repository must get its token here. A
 * row holds a name, and GitHub answers 422 to a token asked for an old name.
 *
 * Warning: after a rename, this changes `owner` and `name` of `repository`.
 * Build the paths of GitHub after this call, not before.
 */
export const repositoryToken = async (
  repository: I18nRepository,
  permissions?: TokenScope['permissions'],
): Promise<string> => {
  const mint = () =>
    installationToken(repository.installationId, {
      repository: repository.name,
      ...(permissions ? { permissions } : {}),
    });

  try {
    return await mint();
  } catch (refusal) {
    if (!(refusal instanceof GithubError) || refusal.status !== 422) throw refusal;

    const unread = (error: unknown) => {
      if (error instanceof UnreachableRepositoryError) throw error;

      logger.error('The new name of a repository was not read', { error });

      return null;
    };
    const known = await alreadyRenamed(repository).catch(unread);
    const current = known ?? (await newNameOf(repository, refusal).catch(unread));

    // The name is good, so GitHub refused for another reason, for example a permission.
    if (!current) throw refusal;

    if (!known) await rename(repository, current);
    Object.assign(repository, current);

    return mint();
  }
};
