import type { Detection } from '@git8n/mcp/api';

/** One value that a field offers (G8N-122). The field writes `value`; the list shows `hint` beside it. */
export interface Suggestion {
  value: string;
  hint?: string;
}

/** The values a list shows at most. A longer list does not help a person choose. */
export const SUGGESTIONS_SHOWN = 50;

type Known = Pick<Detection, 'branches' | 'candidates' | 'folders' | 'manifests' | 'languages'>;

const matches = (value: string, typed: string): boolean => value.toLowerCase().includes(typed.trim().toLowerCase());

const firstOf = (suggestions: Suggestion[]): Suggestion[] => {
  const seen = new Set<string>();

  return suggestions
    .filter((suggestion) => {
      if (seen.has(suggestion.value)) return false;
      seen.add(suggestion.value);
      return true;
    })
    .slice(0, SUGGESTIONS_SHOWN);
};

/** The branches that hold what is typed, the default one first. */
export const branchSuggestions = (known: Known | null, typed: string): Suggestion[] =>
  firstOf(
    (known?.branches ?? [])
      .filter((branch) => matches(branch, typed))
      .map((branch) => (branch === known?.branches?.[0] ? { value: branch, hint: 'par défaut' } : { value: branch })),
  );

/**
 * The folders that hold what is typed. The folders found with languages come
 * first, with their languages, then the other folders of the repository.
 *
 * `connected` names a folder that another project translates already.
 */
export const folderSuggestions = (
  known: Known | null,
  typed: string,
  connected: (path: string) => boolean = () => false,
): Suggestion[] =>
  firstOf([
    ...(known?.candidates ?? [])
      .filter((candidate) => matches(candidate.path, typed))
      .map((candidate) => ({
        value: candidate.path,
        hint: connected(candidate.path) ? 'déjà branché' : candidate.languages.join(', '),
      })),
    ...(known?.folders ?? []).filter((folder) => matches(folder, typed)).map((folder) => ({ value: folder })),
  ]);

/** The `.json` files that hold what is typed. The files inside the folder of the languages come first. */
export const manifestSuggestions = (known: Known | null, typed: string, localesPath: string): Suggestion[] => {
  const folder = localesPath.trim().replace(/\/+$/, '');
  const files = (known?.manifests ?? []).filter((file) => matches(file, typed));
  const inside = (file: string) => folder !== '' && file.startsWith(`${folder}/`);

  return firstOf([...files.filter(inside), ...files.filter((file) => !inside(file))].map((file) => ({ value: file })));
};

/** Common languages, offered after the ones found in the folder. */
export const COMMON_LANGUAGES = [
  'fr',
  'en',
  'de',
  'es',
  'it',
  'pt',
  'pt-BR',
  'nl',
  'pl',
  'sv',
  'da',
  'nb',
  'fi',
  'cs',
  'sk',
  'hu',
  'ro',
  'bg',
  'el',
  'hr',
  'sl',
  'sr',
  'lt',
  'lv',
  'et',
  'uk',
  'ru',
  'tr',
  'ar',
  'he',
  'fa',
  'hi',
  'bn',
  'th',
  'vi',
  'id',
  'ms',
  'ja',
  'ko',
  'zh',
  'zh-Hans',
  'zh-Hant',
  'ca',
  'eu',
  'gl',
] as const;

const languageNames = new Intl.DisplayNames('fr', { type: 'language', fallback: 'code' });

/** « anglais » for `en`. A code that the browser does not know gives itself. */
export const languageNameOf = (code: string): string => {
  try {
    return languageNames.of(code.replace('_', '-')) ?? code;
  } catch {
    return code;
  }
};

const startsLanguage = (typed: string, code: string): boolean => {
  const query = typed.toLowerCase();

  return code.toLowerCase().startsWith(query) || languageNameOf(code).toLowerCase().startsWith(query);
};

/** The languages already written, and the text typed after the last comma. */
const languagesTyped = (value: string): { written: string[]; typed: string } => {
  const parts = value.split(',');
  const typed = parts.pop()!.trim();

  return { written: parts.map((part) => part.trim()).filter(Boolean), typed };
};

/**
 * The languages to add to the list. The ones found in the folder come first,
 * then the common ones. A language already in the list is not offered again.
 *
 * What is typed after the last comma filters by code or by name.
 */
export const languageSuggestions = (known: Known | null, value: string): Suggestion[] => {
  const { written, typed } = languagesTyped(value);
  const offered = (code: string) => !written.includes(code) && (typed === '' || startsLanguage(typed, code));
  const found = (known?.languages ?? []).filter(offered);

  return firstOf([
    ...found.map((code) => ({ value: code, hint: `${languageNameOf(code)} · dans le dossier` })),
    ...COMMON_LANGUAGES.filter(offered).map((code) => ({ value: code, hint: languageNameOf(code) })),
  ]);
};

/**
 * The list with `code` added at its end. The order of the others stays.
 *
 * The text after the last comma is replaced when it starts `code`: it was a
 * search. A whole language there, picked from the full list, stays before `code`.
 */
export const withLanguage = (value: string, code: string): string => {
  const { written, typed } = languagesTyped(value);
  const kept = typed === '' || startsLanguage(typed, code) ? [] : [typed];

  return [...written, ...kept, code].filter(Boolean).join(', ');
};
