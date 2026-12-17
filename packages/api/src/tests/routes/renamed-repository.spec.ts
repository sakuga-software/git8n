import '../setup-env';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { i18nRepositories, type I18nRepository } from '@git8n/db';
import app from '../../app';
import { env } from '@/config/env';
import { db } from '@/db';
import { clearInstallationToken } from '@/services/github-app.service';
import { clearI18nCatalogueCache } from '@/services/i18n-catalogue.service';
import { MissingPermissionError, publishToken } from '@/services/i18n-pull-request.service';
import { repositoryToken, UnreachableRepositoryError } from '@/services/i18n-repository-token.service';
import { insertOrganization, signedInAdmin } from '../db/fixtures';
import { useTestDb } from '../db/test-db';

/** A repository renamed on GitHub after the editor connected it (G8N-123): `acme/old` became `acme/new`. */

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

useTestDb();

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** GitHub: the installation reaches `reachable`, and the old name leads to `redirect`. */
const github = (options: { reachable: string[]; redirect?: string; refusePullRequests?: boolean }) => {
  const minted: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).replace('https://api.github.com', '');

      if (path.endsWith('/access_tokens')) {
        const { repositories = [], permissions = {} } = JSON.parse(String(init?.body)) as {
          repositories?: string[];
          permissions?: Record<string, string>;
        };

        if (repositories.some((name) => !options.reachable.includes(name))) {
          return answer(422, {
            message:
              'There is at least one repository that does not exist or is not accessible to the parent installation.',
          });
        }

        if (options.refusePullRequests && permissions.pull_requests) {
          return answer(422, { message: 'The permissions requested are not granted to this installation.' });
        }

        minted.push(...repositories);

        return answer(201, { token: 'ghs_minted', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }

      if (path.startsWith('/installation/repositories')) {
        return answer(200, { repositories: options.reachable.map((name) => ({ name, owner: { login: 'acme' } })) });
      }

      if (path === '/repos/acme/old' && options.redirect) {
        return answer(200, { name: options.redirect, owner: { login: 'acme' } });
      }

      return answer(404, { message: 'Not Found' });
    }),
  );

  return minted;
};

const connect = async (values: Partial<I18nRepository> = {}): Promise<I18nRepository> => {
  const id = values.id ?? 'row-1';
  const [row] = await db()
    .insert(i18nRepositories)
    .values({
      id,
      organizationId: await insertOrganization(),
      installationId: 42,
      owner: 'acme',
      name: 'old',
      localesPath: 'locales',
      languages: ['fr', 'en'],
      ...values,
    })
    .returning();

  return row;
};

const nameOf = async (id: string) =>
  (await db().select().from(i18nRepositories).where(eq(i18nRepositories.id, id)))[0].name;

beforeEach(() => {
  clearInstallationToken();
  clearI18nCatalogueCache();
  Object.assign(env, { I18N_APP: { appId: '123456', privateKey } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env, { I18N_APP: undefined });
  clearInstallationToken();
  clearI18nCatalogueCache();
});

describe('a repository renamed on GitHub', () => {
  it('gets a token for the new name, and keeps the new name', async () => {
    const minted = github({ reachable: ['new', 'other'], redirect: 'new' });
    const row = await connect();

    expect(await repositoryToken(row, { contents: 'read' })).toBe('ghs_minted');
    expect(minted).toEqual(['new']);
    expect(row.name).toBe('new');
    expect(await nameOf('row-1')).toBe('new');
  });

  it('renames every row of a monorepo, and no other repository', async () => {
    github({ reachable: ['new', 'other'], redirect: 'new' });
    const row = await connect();
    await connect({ id: 'row-2', localesPath: 'apps/web/locales', branchPrefix: 'i18n-web' });
    await connect({ id: 'row-3', name: 'other' });

    await repositoryToken(row);

    expect(await nameOf('row-2')).toBe('new');
    expect(await nameOf('row-3')).toBe('other');
  });

  it('answers every read that meets the rename at the same time', async () => {
    github({ reachable: ['new'], redirect: 'new' });
    const row = await connect();

    expect(await Promise.all([repositoryToken({ ...row }), repositoryToken({ ...row }), repositoryToken(row)])).toEqual(
      ['ghs_minted', 'ghs_minted', 'ghs_minted'],
    );
  });

  it('reads the new name from the database when another call renamed the row', async () => {
    github({ reachable: ['new'], redirect: 'new' });
    const row = await connect();
    const stale = { ...row };

    await repositoryToken(row);
    vi.mocked(fetch).mockClear();

    expect(await repositoryToken(stale)).toBe('ghs_minted');
    expect(stale.name).toBe('new');
    // Only the refused token: the token of the new name is held.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it('says so when the new name is already connected', async () => {
    github({ reachable: ['new'], redirect: 'new' });
    const row = await connect();
    await connect({ id: 'row-2', name: 'new' });

    await expect(repositoryToken(row)).rejects.toThrow(/already connected/);
    expect(await nameOf('row-1')).toBe('old');
  });
});

describe('a repository that the installation does not reach', () => {
  it('is refused when its name leads nowhere', async () => {
    github({ reachable: ['other'] });

    await expect(repositoryToken(await connect())).rejects.toBeInstanceOf(UnreachableRepositoryError);
  });

  it('is refused when its new name is outside the installation', async () => {
    github({ reachable: ['other'], redirect: 'new' });

    await expect(repositoryToken(await connect())).rejects.toBeInstanceOf(UnreachableRepositoryError);
    expect(await nameOf('row-1')).toBe('old');
  });

  it('answers a 424 that names it, and not a 500', async () => {
    github({ reachable: ['other'] });
    await connect();
    const { headers } = await signedInAdmin();

    for (const path of ['progress?repository=row-1', 'catalogue?repository=row-1&language=en']) {
      const response = await app.request(`/i18n/${path}`, { headers });

      expect(response.status).toBe(424);
      expect(await response.text()).toContain('does not reach acme/old');
    }
  });
});

it('still says that a permission is missing when the name is good', async () => {
  github({ reachable: ['old'], refusePullRequests: true });

  await expect(publishToken(await connect({ publishMode: 'pull_request' }))).rejects.toBeInstanceOf(
    MissingPermissionError,
  );
});
