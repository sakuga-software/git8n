import '../setup-env';
import { describe, expect, it } from 'vitest';
import { branchPrefixFor } from '@/services/i18n-repositories.service';

describe('branchPrefixFor (G8N-119)', () => {
  it('keeps i18n for the first row of a repository', () => {
    expect(branchPrefixFor('apps/web/locales', new Set())).toBe('i18n');
  });

  it('names a next row after the application that holds its folder', () => {
    const taken = new Set(['i18n']);

    expect(branchPrefixFor('apps/admin/locales', taken)).toBe('i18n-admin');
    expect(branchPrefixFor('packages/Back_Office/src/i18n', taken)).toBe('i18n-back-office');
    expect(branchPrefixFor('locales', taken)).toBe('i18n-app');
  });

  it('adds a number to a name that another row of the repository holds', () => {
    expect(branchPrefixFor('web/locales', new Set(['i18n', 'i18n-web']))).toBe('i18n-web-2');
    expect(branchPrefixFor('web/locales', new Set(['i18n', 'i18n-web', 'i18n-web-2']))).toBe('i18n-web-3');
  });
});
