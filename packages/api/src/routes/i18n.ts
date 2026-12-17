import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { stream } from 'hono/streaming';
import { HonoEnv } from '@/types/hono';
import { forgetRepository } from '@/utils/cache';
import { getUser } from '@/utils/context';
import { withAuth } from '@/auth';
import {
  authorAddressOf,
  mayPropose,
  mayPublish,
  mayWriteSource,
  mayManageMembers,
  membershipsOf,
  rightsOf,
} from '@/services/i18n-rights.service';
import {
  addPerson,
  changeInvitation,
  changeMember,
  invitationIn,
  listMembers,
  MemberError,
  removeInvitation,
  removeMember,
} from '@/services/i18n-members.service';
import {
  acknowledge,
  createKeys,
  propose,
  heldProposedKeys,
  publish,
  heldWaiting,
  type Author,
} from '@/services/i18n-git.service';
import { avatarsByInstallation } from '@/services/i18n-avatars.service';
import {
  ask as askGithub,
  GithubAppNotConfiguredError,
  GithubError,
  installations,
  repositoriesOf,
} from '@/services/github-app.service';
import { getCatalogue, manifestPathOf, watchCatalogue } from '@/services/i18n-catalogue.service';
import { progressOf } from '@/services/i18n-progress.service';
import {
  addRepository,
  languagesOf,
  listRepositories,
  repositoryOrReason,
  NotOnGithubError,
  updateRepository,
  UnknownLanguageError,
  UnknownRepositoryError,
} from '@/services/i18n-repositories.service';
import { heldLastPullOf, MissingPermissionError, PublishConflictError } from '@/services/i18n-pull-request.service';
import { repositoryToken, UnreachableRepositoryError } from '@/services/i18n-repository-token.service';
import { UnwritableKeyError } from '@/services/i18n-git.service';
import { detect } from '@/services/i18n-detection.service';
import { reachableRepositories } from '@/services/i18n-reachable.service';
import { overview } from '@/services/i18n-overview.service';
import { env } from '@/config/env';
import {
  detectionQuerySchema,
  reachableQuerySchema,
  overviewQuerySchema,
  newKeysSchema,
  newRepositorySchema,
  proposalSchema,
  publicationSchema,
  memberChangeSchema,
  newMemberSchema,
  repositoryChangeSchema,
  reviewSchema,
} from '@/schemas/i18n';
import { auth } from '@/auth';
import { logger } from '@/utils/logger';

const router = new Hono<HonoEnv>();

/**
 * The translations (DB-210).
 *
 * An admin or a member of the repository may read (DB-637). An admin opens
 * the page, a translator does the work, and neither is the other. Setting a repository up is for an
 * admin alone: somebody with access takes that step once, so a translator is
 * added with none.
 */
const signedIn = withAuth();

/** Refuses an account that is neither an admin nor a member of `repositoryId`, or of any repository when it is absent. */
const refuseAStranger = async (c: Parameters<typeof signedIn>[0], repositoryId?: string) => {
  const user = getUser(c);

  if (user.admin === true) return;
  if ((await membershipsOf(user.id, repositoryId)).length > 0) return;

  throw new HTTPException(403, { message: 'This account neither administers nor translates.' });
};

const refuseANonAdmin = (c: Parameters<typeof signedIn>[0]) => {
  if (getUser(c).admin !== true) {
    throw new HTTPException(403, { message: 'Setting a repository up is for an administrator.' });
  }
};

/**
 * The repository that a request names, when the account may read it (DB-637).
 *
 * An admin gets the reason when the repository is not there, with the list of
 * the repositories. Any other account gets the same 403 for a repository that
 * is not there and for one where it is not a member. A different answer would
 * tell which repositories the editor holds.
 */
const readableRepository = async (c: Parameters<typeof signedIn>[0], id: string | undefined) => {
  const user = getUser(c);

  if (user.admin === true) return answer(() => repositoryOrReason(id));

  if (!id) throw new HTTPException(400, { message: 'Name the repository to read, with ?repository=.' });

  if ((await membershipsOf(user.id, id)).length === 0) {
    throw new HTTPException(403, { message: 'This account is not a member of this repository.' });
  }

  return answer(() => repositoryOrReason(id));
};

/**
 * Turns what nobody set up into the status the page names.
 *
 * An operator acts on a GitHub App with no secrets, and on a setup with no
 * repository. Neither is « nothing to translate ».
 */
const answer = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    // An installation that lacks a permission is a setup to finish, as an App
    // with no secrets is: an owner of the installation acts, not the caller.
    if (error instanceof GithubAppNotConfiguredError || error instanceof MissingPermissionError) {
      throw new HTTPException(503, { message: error.message });
    }

    // Not a 503: the editor shows a 503 of a publication as a missing permission.
    if (error instanceof UnreachableRepositoryError) {
      throw new HTTPException(424, { message: error.message });
    }

    if (error instanceof PublishConflictError) {
      throw new HTTPException(409, { message: error.message });
    }

    // The caller named something that is not there. A 500 would hide the list
    // of what exists.
    if (
      error instanceof UnknownRepositoryError ||
      error instanceof UnknownLanguageError ||
      error instanceof UnwritableKeyError
    ) {
      throw new HTTPException(400, { message: error.message });
    }

    throw error;
  }
};

/**
 * Does a write to a repository, then drops every answer held of it.
 *
 * The drop also runs if the write fails: a write can fail after its commit,
 * for example when the pull request is not opened.
 */
const write = async <T>(repositoryId: string, change: () => Promise<T>): Promise<T> => {
  try {
    return await answer(change);
  } finally {
    forgetRepository(repositoryId);
  }
};

/** The repositories the editor translates. */
router.get('/repositories', signedIn, async (c) => {
  await refuseAStranger(c);

  const user = getUser(c);
  const [rows, avatars, memberships] = await Promise.all([
    listRepositories(),
    avatarsByInstallation(),
    membershipsOf(user.id),
  ]);
  const memberOf = new Set(memberships.map((membership) => membership.repositoryId));

  return c.json({
    success: true,
    data: rows
      .filter((row) => user.admin === true || memberOf.has(row.id))
      .map((row) => ({
        id: row.id,
        owner: row.owner,
        name: row.name,
        label: row.label,
        avatarUrl: avatars.get(row.installationId) ?? null,
        // The settings read the detection with it (G8N-122). Only an admin opens them.
        ...(user.admin === true ? { installationId: row.installationId } : {}),
        branch: row.branch,
        branchPrefix: row.branchPrefix,
        localesPath: row.localesPath,
        manifestPath: manifestPathOf(row),
        publishMode: row.publishMode,
        proposalCommitTemplate: row.proposalCommitTemplate,
        publicationCommitTemplate: row.publicationCommitTemplate,
        pullRequestTitleTemplate: row.pullRequestTitleTemplate,
        pullRequestBodyTemplate: row.pullRequestBodyTemplate,
        ...languagesOf(row),
      })),
  });
});

/**
 * The page of every repository (DB-610): one page of them, searched and
 * sorted, with how far each language is and the pull request that waits.
 *
 * `/repositories` keeps its answer, the whole list with no progress: the MCP
 * server and the picker of the table read it.
 */
router.get('/overview', signedIn, async (c) => {
  await refuseAStranger(c);

  const { data, error, success } = overviewQuerySchema.safeParse(c.req.query());

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const user = getUser(c);
  // An admin reads every repository. A member reads its repositories, every
  // language of one where it writes the source, else the languages of its row.
  const access =
    user.admin === true
      ? undefined
      : new Map(
          (await membershipsOf(user.id)).map((membership) => [
            membership.repositoryId,
            membership.writesSource ? undefined : membership.languages,
          ]),
        );

  return c.json({ success: true, data: await answer(() => overview({ ...data, access })) });
});

/**
 * Changes a connected repository: its place, its languages, how it publishes
 * (DB-606) and the formats of its messages (DB-609). An absent field keeps its value.
 */
router.patch('/repositories/:id', signedIn, async (c) => {
  refuseANonAdmin(c);

  const { data, error, success } = await parsed(c, repositoryChangeSchema);

  // A refusal takes the shape of the other validation errors of the API
  // (`errorHandler`): a message, and one entry by field in `errors`. The page
  // shows each one under its field.
  if (!success) {
    const errors = error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }));

    return c.json(
      {
        message: errors.map((entry) => (entry.field ? `${entry.field}: ${entry.message}` : entry.message)).join('; '),
        errors,
      },
      400,
    );
  }

  const repository = await answer(() =>
    updateRepository(c.req.param('id'), data).catch((error: unknown) => {
      if (error instanceof NotOnGithubError) return { refused: { field: error.field, message: error.message } };

      // GitHub failed to answer the check, for a reason other than a missing
      // path. The change is not written, and the reason stays readable.
      if (error instanceof GithubError) {
        throw new HTTPException(502, { message: `GitHub did not answer the check of the change: ${error.message}` });
      }

      throw error;
    }),
  );

  if ('refused' in repository) {
    return c.json({ message: repository.refused.message, errors: [repository.refused] }, 400);
  }

  return c.json({ success: true, data: { ...repository, ...languagesOf(repository) } });
});

/**
 * The pull request that carries the publications of a repository (DB-606).
 *
 * `pullRequest` is the last one, open or not, so the page says « fusionnée »
 * after a merge. A repository that publishes by commit has none.
 */
router.get('/publication', signedIn, async (c) => {
  const repository = await readableRepository(c, c.req.query('repository'));

  if (repository.publishMode !== 'pull_request') {
    return c.json({ success: true, data: { publishMode: repository.publishMode, pullRequest: null } });
  }

  const pullRequest = await answer(() => heldLastPullOf(repository));

  return c.json({ success: true, data: { publishMode: repository.publishMode, pullRequest } });
});

/**
 * What the GitHub App can reach, which is how a repository is found rather
 * than typed. An admin installs the App, reads this, and adds one.
 */
router.get('/installations', signedIn, async (c) => {
  refuseANonAdmin(c);

  return c.json({
    success: true,
    data: await answer(async () => {
      const found = await installations();

      return Promise.all(
        found.map(async (installation) => ({
          ...installation,
          repositories: await repositoriesOf(installation.id),
        })),
      );
    }),
  });
});

/**
 * How a repository of an installation holds its locales, before an admin
 * connects it (DB-581): its branch, the folders that hold languages, and the
 * manifest beside them. The page fills its form with it.
 */
router.get('/detection', signedIn, async (c) => {
  refuseANonAdmin(c);

  const { data, error, success } = detectionQuerySchema.safeParse(c.req.query());

  if (!success) {
    throw new HTTPException(400, {
      message: `A detection needs installationId, owner and name. ${JSON.stringify(error.issues)}`,
    });
  }

  return c.json({ success: true, data: await answer(() => detect(data)) });
});

/**
 * The repositories the installations reach, one page at a time, for the
 * picker of the page (DB-581). `q` searches every page, not only the loaded ones.
 */
router.get('/installations/repositories', signedIn, async (c) => {
  refuseANonAdmin(c);

  const { data, error, success } = reachableQuerySchema.safeParse(c.req.query());

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  return c.json({
    success: true,
    data: await answer(() =>
      reachableRepositories({ page: data.page, perPage: data.perPage, q: data.q, fresh: data.fresh === '1' }),
    ),
  });
});

/** Writes down a repository to translate, and what it takes to read it. */
router.post('/repositories', signedIn, async (c) => {
  refuseANonAdmin(c);

  // A body that is not JSON is a bad request, not a failure of the server.
  const sent = await c.req.json().catch(() => undefined);
  const { data, error, success } = newRepositorySchema.safeParse(sent);

  if (!success) {
    throw new HTTPException(400, {
      message: `A repository needs installationId, owner, name, localesPath and languages, the source language first. ${JSON.stringify(error.issues)}`,
    });
  }

  const { repository, created } = await answer(() => addRepository(data, getUser(c).id));

  return c.json({ success: true, data: { ...repository, ...languagesOf(repository), created } });
});

/** Every key of the source, beside what one language says about it. */
router.get('/catalogue', signedIn, async (c) => {
  const language = c.req.query('language');

  if (!language) {
    throw new HTTPException(400, { message: 'Name the language to read, with ?language=.' });
  }

  const repository = await readableRepository(c, c.req.query('repository'));

  return c.json({ success: true, data: await answer(() => getCatalogue(repository, language)) });
});

/**
 * The catalogue of `/catalogue`, with the progress of a cold read before it (DB-654).
 *
 * The answer is NDJSON, one object per line: `{ progress: { done, total } }`
 * while the files come, then `{ catalogue }`, or `{ error: { status, message } }`.
 * The status of the response is already sent when a read fails, so the line
 * carries it. A warm catalogue answers its one line at once.
 */
router.get('/catalogue/stream', signedIn, async (c) => {
  const language = c.req.query('language');

  if (!language) {
    throw new HTTPException(400, { message: 'Name the language to read, with ?language=.' });
  }

  const repository = await readableRepository(c, c.req.query('repository'));

  c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
  c.header('Cache-Control', 'no-store');

  return stream(c, async (out) => {
    const line = (value: unknown) => out.write(`${JSON.stringify(value)}\n`);
    const stop = watchCatalogue(repository.id, language, (progress) => void line({ progress }));

    try {
      await line({ catalogue: await answer(() => getCatalogue(repository, language)) });
    } catch (error) {
      if (error instanceof HTTPException) {
        await line({ error: { status: error.status, message: error.message } });
      } else {
        logger.error('Unhandled error', error);
        await line({ error: { status: 500, message: 'Internal Server Error' } });
      }
    } finally {
      stop();
    }
  });
});

/**
 * How far each language of a repository is: published, proposed, missing (DB-268).
 *
 * An account reads the languages it can open and no other: the source for
 * every account, every target for an admin and for an account that writes the
 * source, the languages of its row for a translator. That is the list the editor offers it. A member of
 * another repository reads nothing of this one.
 */
router.get('/progress', signedIn, async (c) => {
  const user = getUser(c);
  const repository = await readableRepository(c, c.req.query('repository'));

  const rights = await rightsOf(user.id, repository.id);
  const all = await answer(() => progressOf(repository));
  const everyLanguage = user.admin === true || rights?.writesSource === true;
  // Every account that opens the repository reads its source (DB-675).
  const { source } = languagesOf(repository);

  return c.json({
    success: true,
    data: everyLanguage
      ? all
      : all.filter((row) => row.language === source || rights?.languages.includes(row.language)),
  });
});

/** Reads a body, or answers what is wrong with it rather than failing on it. */
const parsed = async <T>(c: Parameters<typeof signedIn>[0], schema: { safeParse: (value: unknown) => T }) => {
  // A body that is not JSON is a bad request, not a failure of the server.
  const sent = await c.req.json().catch(() => undefined);

  return schema.safeParse(sent);
};

/** Who the batch is authored by, without putting a personal address in git. */
const authorOf = (c: Parameters<typeof signedIn>[0]): Author => {
  const user = getUser(c);

  return { name: user.name, email: authorAddressOf(user.id) };
};

/**
 * Writes a batch of translations on the branch of its language.
 *
 * A proposal needs a row that names the language. An admin with no such row is
 * refused: reading the catalogue is an admin page, writing a language is a
 * grant.
 */
router.post('/proposals', signedIn, async (c) => {
  const { data, error, success } = await parsed(c, proposalSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const repository = await readableRepository(c, data.repository);
  const rights = await rightsOf(getUser(c).id, repository.id);
  // The source is proposed and published by `writes_source` alone (DB-607). A
  // grant of the source language as a target grants nothing here.
  const allowed =
    data.language === languagesOf(repository).source ? mayWriteSource(rights) : mayPropose(rights, data.language);

  if (!allowed) {
    throw new HTTPException(403, { message: `This account may not propose in ${data.language}.` });
  }

  const proposal = await write(repository.id, () =>
    propose(repository, data.language, data.values, authorOf(c), data.readAt),
  );

  return c.json({ success: true, data: proposal });
});

/** The batches that sit on the branch of a language and not on the base. */
router.get('/proposals', signedIn, async (c) => {
  const language = c.req.query('language');

  if (!language) {
    throw new HTTPException(400, { message: 'Name the language to read, with ?language=.' });
  }

  const repository = await readableRepository(c, c.req.query('repository'));

  return c.json({ success: true, data: await answer(() => heldWaiting(repository, language)) });
});

/** The keys that wait on the branch of a language, with the batch a publication names for each. */
router.get('/proposals/keys', signedIn, async (c) => {
  const language = c.req.query('language');

  if (!language) {
    throw new HTTPException(400, { message: 'Name the language to read, with ?language=.' });
  }

  const repository = await readableRepository(c, c.req.query('repository'));

  return c.json({ success: true, data: await answer(() => heldProposedKeys(repository, language)) });
});

/**
 * Copies approved keys from the branch of a language onto the base branch.
 *
 * Publishing needs the reviewer role on that language. A translator proposes
 * and does not publish their own work.
 */
router.post('/publications', signedIn, async (c) => {
  const { data, error, success } = await parsed(c, publicationSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const repository = await readableRepository(c, data.repository);
  const rights = await rightsOf(getUser(c).id, repository.id);
  // In the source, the account that writes it also reviews it (DB-607).
  const allowed =
    data.language === languagesOf(repository).source ? mayWriteSource(rights) : mayPublish(rights, data.language);

  if (!allowed) {
    throw new HTTPException(403, { message: `This account may not publish ${data.language}.` });
  }

  const publication = await write(repository.id, () => publish(repository, data.language, data.approved, authorOf(c)));

  return c.json({ success: true, data: publication });
});

/**
 * Keeps translations as they are, after their source changed (DB-607).
 *
 * It needs the reviewer role on the language, as a publication does: it is one.
 * A key that is not to read again is answered in `skipped`, not refused.
 */
router.post('/reviews', signedIn, async (c) => {
  const { data, error, success } = await parsed(c, reviewSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const repository = await readableRepository(c, data.repository);

  if (!mayPublish(await rightsOf(getUser(c).id, repository.id), data.language)) {
    throw new HTTPException(403, { message: `This account may not review ${data.language}.` });
  }

  const reviewed = await write(repository.id, () => acknowledge(repository, data.language, data.keys, authorOf(c)));

  return c.json({ success: true, data: reviewed });
});

/**
 * Adds keys to the source language, on the base branch (DB-238).
 *
 * It needs the right to write the source, which is a right of its own. A
 * translator, a reviewer and an admin are each refused without it.
 */
router.post('/keys', signedIn, async (c) => {
  const { data, error, success } = await parsed(c, newKeysSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const repository = await readableRepository(c, data.repository);

  if (!mayWriteSource(await rightsOf(getUser(c).id, repository.id))) {
    throw new HTTPException(403, { message: 'This account may not write the source language.' });
  }

  const created = await write(repository.id, () => createKeys(repository, data.values, authorOf(c)));

  return c.json({ success: true, data: created });
});

/** What the signed-in account may do, in each repository where it is a member. */
router.get('/me', signedIn, async (c) => {
  const user = getUser(c);

  const admin = user.admin === true;

  return c.json({
    success: true,
    data: {
      admin,
      memberships: await membershipsOf(user.id),
      // Installing the App is the first step of connecting a repository, which is for an admin alone.
      installUrl: admin ? `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new` : null,
    },
  });
});

/**
 * The repository of a request on its members, when the account manages them:
 * an admin, or an owner of the repository (DB-637).
 */
const managedRepository = async (c: Parameters<typeof signedIn>[0]) => {
  const repository = await readableRepository(c, c.req.param('id'));
  const user = getUser(c);

  if (!mayManageMembers(user.admin === true, await rightsOf(user.id, repository.id))) {
    throw new HTTPException(403, { message: 'Only an admin or an owner of the repository manages its members.' });
  }

  return repository;
};

/** Answers a refusal of the members with its status, and lets any other failure through. */
const membersAnswer = async <T>(change: () => Promise<T>): Promise<T> => {
  try {
    return await change();
  } catch (error) {
    if (error instanceof MemberError) throw new HTTPException(error.status, { message: error.message });

    throw error;
  }
};

/** The members of a repository, and the invitations that wait for a first sign-in. */
router.get('/repositories/:id/members', signedIn, async (c) => {
  const repository = await managedRepository(c);

  return c.json({ success: true, data: await listMembers(repository) });
});

/**
 * Adds a person by address or by GitHub login.
 *
 * A person with an account becomes a member at once. Another person gets an
 * invitation. An invitation by address also sends the magic link (DB-645).
 */
router.post('/repositories/:id/members', signedIn, async (c) => {
  const repository = await managedRepository(c);
  const { data, error, success } = await parsed(c, newMemberSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  const resolveLogin = async (login: string) => {
    try {
      const token = await repositoryToken(repository);
      const found = await askGithub<{ id: number; login: string }>(`/users/${encodeURIComponent(login)}`, token);

      return { id: String(found.id), login: found.login };
    } catch (failure) {
      if (failure instanceof GithubError && failure.status === 404) return null;

      throw failure;
    }
  };

  const added = await membersAnswer(() =>
    answer(() => addPerson(repository, data as Parameters<typeof addPerson>[1], getUser(c).id, resolveLogin)),
  );

  // The invitation is written. A link that does not leave is sent again from the list, not by a second add.
  const linkSent =
    added.outcome === 'invited' && added.by === 'email' && data.email
      ? await sendInvitationLink(c, data.email)
      : undefined;

  return c.json({ success: true, data: { ...added, ...(linkSent === undefined ? {} : { linkSent }) } }, 201);
});

/** Asks better-auth for the magic link of an invited address. False when it failed: the caller says so. */
const sendInvitationLink = async (c: Parameters<typeof signedIn>[0], email: string): Promise<boolean> => {
  try {
    await auth().api.signInMagicLink({ body: { email, callbackURL: '/' }, headers: c.req.raw.headers });

    return true;
  } catch (error) {
    logger.error('The magic link of an invitation was not asked for', { error });

    return false;
  }
};

/** Sends the magic link of an invitation by address again (DB-645). */
router.post('/repositories/:id/invitations/:invitationId/link', signedIn, async (c) => {
  const repository = await managedRepository(c);
  const invitation = await membersAnswer(() => invitationIn(repository, c.req.param('invitationId')));

  if (!invitation.email) {
    throw new HTTPException(400, { message: 'This invitation names a GitHub login. The person signs in with GitHub.' });
  }

  if (!(await sendInvitationLink(c, invitation.email))) {
    throw new HTTPException(502, { message: 'The link could not be sent. Try again in a moment.' });
  }

  return c.json({ success: true, data: null });
});

router.patch('/repositories/:id/members/:memberId', signedIn, async (c) => {
  const repository = await managedRepository(c);
  const { data, error, success } = await parsed(c, memberChangeSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  await membersAnswer(() => changeMember(repository, c.req.param('memberId'), data));

  return c.json({ success: true, data: null });
});

router.delete('/repositories/:id/members/:memberId', signedIn, async (c) => {
  const repository = await managedRepository(c);

  await membersAnswer(() => removeMember(repository, c.req.param('memberId')));

  return c.json({ success: true, data: null });
});

router.patch('/repositories/:id/invitations/:invitationId', signedIn, async (c) => {
  const repository = await managedRepository(c);
  const { data, error, success } = await parsed(c, memberChangeSchema);

  if (!success) throw new HTTPException(400, { message: JSON.stringify(error.issues) });

  await membersAnswer(() => changeInvitation(repository, c.req.param('invitationId'), data));

  return c.json({ success: true, data: null });
});

router.delete('/repositories/:id/invitations/:invitationId', signedIn, async (c) => {
  const repository = await managedRepository(c);

  await membersAnswer(() => removeInvitation(repository, c.req.param('invitationId')));

  return c.json({ success: true, data: null });
});

export default router;
