import { describe, expect, it } from 'vitest';
import {
  branchSuggestions,
  folderSuggestions,
  languageNameOf,
  languageSuggestions,
  manifestSuggestions,
  SUGGESTIONS_SHOWN,
  withLanguage,
} from './suggestions';

const known = {
  branches: ['main', 'develop', 'feature/i18n'],
  candidates: [
    { path: 'apps/web/locales', languages: ['en', 'fr'] },
    { path: 'apps/admin/locales', languages: ['fr'] },
  ],
  folders: ['apps', 'apps/web', 'apps/web/locales', 'apps/admin', 'apps/admin/locales', 'docs'],
  manifests: ['package.json', 'apps/admin/locales/manifest.json', 'apps/web/locales/manifest.json'],
  languages: ['fr', 'en', 'pt-BR'],
};

describe('branchSuggestions', () => {
  it('offers the branches that hold what is typed, the default one first and marked', () => {
    expect(branchSuggestions(known, '')).toEqual([
      { value: 'main', hint: 'par défaut' },
      { value: 'develop' },
      { value: 'feature/i18n' },
    ]);
    expect(branchSuggestions(known, 'I18N')).toEqual([{ value: 'feature/i18n' }]);
  });

  it('offers nothing before a detection, or from a server that names no branch', () => {
    expect(branchSuggestions(null, '')).toEqual([]);
    expect(branchSuggestions({ ...known, branches: undefined }, '')).toEqual([]);
  });
});

describe('folderSuggestions', () => {
  it('offers the folders found with languages first, then the others, each one time', () => {
    expect(folderSuggestions(known, 'locales', (path) => path === 'apps/web/locales')).toEqual([
      { value: 'apps/web/locales', hint: 'déjà branché' },
      { value: 'apps/admin/locales', hint: 'fr' },
    ]);
    expect(folderSuggestions(known, 'apps/').map((suggestion) => suggestion.value)).toEqual([
      'apps/web/locales',
      'apps/admin/locales',
      'apps/web',
      'apps/admin',
    ]);
  });

  it('shows a limited number of folders', () => {
    const many = { ...known, folders: Array.from({ length: SUGGESTIONS_SHOWN + 10 }, (_, index) => `f${index}`) };

    expect(folderSuggestions(many, 'f')).toHaveLength(SUGGESTIONS_SHOWN);
  });
});

describe('manifestSuggestions', () => {
  it('offers the files inside the folder of the languages first', () => {
    expect(manifestSuggestions(known, '', 'apps/web/locales/').map((suggestion) => suggestion.value)).toEqual([
      'apps/web/locales/manifest.json',
      'package.json',
      'apps/admin/locales/manifest.json',
    ]);
  });

  it('does not count a folder whose name only starts like the folder of the languages', () => {
    expect(manifestSuggestions(known, '', 'apps/web/loc')[0].value).toBe('package.json');
  });
});

describe('languageSuggestions', () => {
  it('offers the languages of the folder first, then the common ones, never one already written', () => {
    const offered = languageSuggestions(known, 'fr, ').map((suggestion) => suggestion.value);

    expect(offered.slice(0, 2)).toEqual(['en', 'pt-BR']);
    expect(offered).not.toContain('fr');
    expect(new Set(offered).size).toBe(offered.length);
  });

  it('offers every language not written when the list opens with its button', () => {
    expect(languageSuggestions(known, 'fr, en, ').map((suggestion) => suggestion.value)).not.toContain('en');
    expect(languageSuggestions(known, 'fr, en, ')[0].value).toBe('pt-BR');
  });

  it('filters by the code or by the name typed after the last comma', () => {
    expect(languageSuggestions(known, 'fr, al').map((suggestion) => suggestion.value)).toEqual(['de']);
    expect(languageSuggestions(known, 'fr, ja').map((suggestion) => suggestion.value)).toEqual(['ja']);
  });

  it('names a language in French', () => {
    expect(languageNameOf('de')).toBe('allemand');
    expect(languageNameOf('pt_BR')).toMatch(/portugais/);
  });
});

describe('withLanguage', () => {
  it('puts the code in place of what is typed after the last comma, and keeps the order', () => {
    expect(withLanguage('fr, en, al', 'de')).toBe('fr, en, de');
    expect(withLanguage('fr, ', 'en')).toBe('fr, en');
    expect(withLanguage('', 'fr')).toBe('fr');
  });

  it('keeps a whole language written last when the code comes from the full list', () => {
    expect(withLanguage('fr, en', 'de')).toBe('fr, en, de');
    expect(withLanguage('fr, en, ', 'de')).toBe('fr, en, de');
  });
});
