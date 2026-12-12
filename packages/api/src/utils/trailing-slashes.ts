/**
 * Removes the slashes at the end of a path.
 *
 * The regular expression `/\/+$/` costs a time that grows with the square of
 * the length when the text holds many slashes and ends with another character.
 * The loop reads each character one time.
 */
export const withoutTrailingSlashes = (path: string): string => {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
};

/**
 * Removes the empty segments of a path: `/apps//web/locales/` gives `apps/web/locales`.
 *
 * GitHub reads the two forms as one folder, because `insideRepository` drops
 * the same segments. Two rows must not hold one folder in two forms.
 */
export const withoutEmptySegments = (path: string): string =>
  path
    .split('/')
    .filter((segment) => segment.length > 0)
    .join('/');
