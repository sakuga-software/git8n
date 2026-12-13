import { describe, expect, it } from 'vitest';
import {
  bodyOf,
  connectedFolderOf,
  languagesOf,
  problemsOf,
  pushedAgo,
  setupReturnOf,
  suggestedLabelOf,
  withPage,
  type ConnectForm,
} from './connect-flow';

describe('setupReturnOf', () => {
  it('reads the installation and the action that GitHub sends back', () => {
    expect(setupReturnOf('?installation_id=123&setup_action=install')).toEqual({
      installationId: 123,
      action: 'install',
    });
    expect(setupReturnOf('?installation_id=7&setup_action=update')).toEqual({ installationId: 7, action: 'update' });
  });

  it('answers nothing for an address that is not a return of GitHub', () => {
    expect(setupReturnOf('')).toEqual({ installationId: null, action: null });
    expect(setupReturnOf('?installation_id=abc&setup_action=delete')).toEqual({ installationId: null, action: null });
  });
});

describe('withPage', () => {
  const row = (owner: string, name: string) => ({ installationId: 1, account: owner, owner, name, private: false });

  it('appends the rows of a page and marks the ones the editor holds', () => {
    const rows = [
      { id: 'r1', owner: 'Acme', name: 'App', localesPath: 'apps/web/locales', label: null },
      { id: 'r2', owner: 'acme', name: 'app', localesPath: 'apps/admin/locales', label: 'Admin' },
    ];

    expect(withPage([], [row('acme', 'web'), row('acme', 'app')], rows)).toEqual([
      { ...row('acme', 'web'), connected: [] },
      {
        ...row('acme', 'app'),
        connected: [
          { id: 'r1', localesPath: 'apps/web/locales', label: null },
          { id: 'r2', localesPath: 'apps/admin/locales', label: 'Admin' },
        ],
      },
    ]);
  });

  /** A repository installed while the admin scrolls moves the next pages by one. */
  it('keeps each repository once when two pages overlap', () => {
    const first = withPage([], [row('acme', 'a'), row('acme', 'b')], []);

    expect(withPage(first, [row('acme', 'B'), row('acme', 'c'), row('acme', 'c')], []).map((r) => r.name)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
});

describe('languagesOf', () => {
  it('reads the languages in the order typed, each once, whatever separates them', () => {
    expect(languagesOf(' fr, en ;pt-BR  en ')).toEqual(['fr', 'en', 'pt-BR']);
    expect(languagesOf('  ')).toEqual([]);
  });
});

const form = (fields: Partial<ConnectForm> = {}): ConnectForm => ({
  label: '',
  branch: 'main',
  localesPath: 'src/locales',
  manifestPath: '',
  languages: 'fr, en',
  ...fields,
});

describe('problemsOf', () => {
  it('finds nothing wrong in a complete form', () => {
    expect(problemsOf(form())).toEqual({});
  });

  it('refuses a name longer than the API takes', () => {
    expect(problemsOf(form({ label: 'x'.repeat(100) }))).toEqual({});
    expect(problemsOf(form({ label: 'x'.repeat(101) }))).toHaveProperty('label');
  });

  it('names each field that is empty', () => {
    expect(Object.keys(problemsOf(form({ branch: ' ', localesPath: '', languages: '' })))).toEqual([
      'branch',
      'localesPath',
      'languages',
    ]);
  });

  it('refuses the paths that climb out of the repository, as the API does', () => {
    expect(problemsOf(form({ localesPath: 'a/../b', branch: 'x/..', manifestPath: '../m.json' }))).toMatchObject({
      localesPath: expect.any(String),
      branch: expect.any(String),
      manifestPath: expect.any(String),
    });
  });

  it('refuses a manifest that is not a .json file and a language that is not a tag', () => {
    expect(problemsOf(form({ manifestPath: 'locales/manifest.yaml', languages: 'fr, en/US' }))).toMatchObject({
      manifestPath: expect.any(String),
      languages: expect.any(String),
    });
  });
});

describe('bodyOf', () => {
  const choice = { installationId: 9, account: 'acme', owner: 'acme', name: 'web', private: true, connected: [] };

  it('sends no manifest when the field is empty, and no slash at the end of the folder', () => {
    expect(bodyOf(choice, form({ localesPath: 'src/locales/ ' }))).toEqual({
      installationId: 9,
      owner: 'acme',
      name: 'web',
      branch: 'main',
      localesPath: 'src/locales',
      languages: ['fr', 'en'],
      publishMode: 'commit',
    });
  });

  it('sends the manifest that was typed', () => {
    expect(bodyOf(choice, form({ manifestPath: 'i18n.json' }))).toMatchObject({ manifestPath: 'i18n.json' });
  });

  it('sends the name that was typed, trimmed, and no name for an empty field (G8N-118)', () => {
    expect(bodyOf(choice, form({ label: '  Shop — web ' }))).toMatchObject({ label: 'Shop — web' });
    expect(bodyOf(choice, form({ label: ' ' }))).not.toHaveProperty('label');
  });

  it('sends the mode of publication that was chosen', () => {
    expect(bodyOf(choice, form({}), 'pull_request')).toMatchObject({ publishMode: 'pull_request' });
  });
});

describe('connectedFolderOf (G8N-119)', () => {
  const choice = {
    installationId: 9,
    account: 'acme',
    owner: 'acme',
    name: 'shop',
    private: true,
    connected: [{ id: 'r1', localesPath: 'apps/web/locales', label: 'Web' }],
  };

  it('finds the row of a folder typed with a slash at its end', () => {
    expect(connectedFolderOf(choice, ' apps/web/locales/ ')?.id).toBe('r1');
  });

  it('finds no row for another folder of the same repository', () => {
    expect(connectedFolderOf(choice, 'apps/admin/locales')).toBeNull();
  });
});

describe('suggestedLabelOf (G8N-120)', () => {
  const alone = { name: 'shop', connected: [] };

  it('offers no name for a repository with one folder of locales', () => {
    expect(suggestedLabelOf(alone, 'src/locales', 1)).toBeNull();
  });

  it('names a folder of a monorepo after the application that holds it', () => {
    expect(suggestedLabelOf(alone, 'apps/admin/locales', 2)).toBe('shop — admin');
    expect(suggestedLabelOf(alone, 'packages/site/src/i18n', 3)).toBe('shop — site');
  });

  it('names the next folder of a connected repository, even when the detection finds one folder', () => {
    const connected = { name: 'shop', connected: [{ id: 'r1', localesPath: 'apps/web/locales', label: null }] };

    expect(suggestedLabelOf(connected, 'apps/admin/locales', 1)).toBe('shop — admin');
  });

  it('offers no name for a folder that only says locales', () => {
    expect(suggestedLabelOf(alone, 'locales', 2)).toBeNull();
  });
});

describe('pushedAgo (DB-653)', () => {
  const now = Date.parse('2026-10-27T17:00:00Z');

  it('says how long ago the last push was, in the largest unit that fits', () => {
    expect(pushedAgo('2026-10-27T16:59:30Z', now)).toBe('à l’instant');
    expect(pushedAgo('2026-10-27T16:45:00Z', now)).toBe('il y a 15 minutes');
    expect(pushedAgo('2026-10-27T14:00:00Z', now)).toBe('il y a 3 heures');
    expect(pushedAgo('2026-10-26T17:00:00Z', now)).toBe('hier');
    expect(pushedAgo('2025-10-01T00:00:00Z', now)).toBe('l’année dernière');
  });

  it('says nothing for a repository with no date', () => {
    expect(pushedAgo(null, now)).toBeNull();
    expect(pushedAgo(undefined, now)).toBeNull();
  });
});
